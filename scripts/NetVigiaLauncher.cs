using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace NetVigiaLauncher
{
    static class Program
    {
        private const string AppTitle = "NetVigia NVR 2.0";
        private const string RunRegKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
        private const string RunValueName = "NetVigiaNVR";
        private const int Port = 8095;

        [STAThread]
        static void Main(string[] args)
        {
            bool startMinimized = false;
            foreach (string a in args)
            {
                if (string.Equals(a, "--minimized", StringComparison.OrdinalIgnoreCase))
                {
                    startMinimized = true;
                }
            }

            bool createdNew;
            using (Mutex mutex = new Mutex(true, @"Local\NetVigiaNVR_SingleInstance_8095", out createdNew))
            {
                if (!createdNew)
                {
                    // Already running: just open web UI
                    OpenBrowser();
                    return;
                }

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new TrayAppContext(startMinimized));
            }
        }

        public static void OpenBrowser()
        {
            try
            {
                Process.Start(new ProcessStartInfo("http://localhost:" + Port) { UseShellExecute = true });
            }
            catch { }
        }
    }

    class TrayAppContext : ApplicationContext
    {
        private readonly string appDir;
        private readonly string dataDir;
        private readonly string nodeExe;
        private readonly NotifyIcon trayIcon;
        private readonly ToolStripMenuItem statusItem;
        private readonly ToolStripMenuItem autoStartItem;
        private readonly System.Threading.Timer healthTimer;
        private Process nodeProc;
        private volatile bool externalServerAdopted = false;
        private volatile bool exiting = false;

        public TrayAppContext(bool startMinimized)
        {
            appDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
            dataDir = ResolveDataDir(appDir);
            Directory.CreateDirectory(dataDir);
            Directory.CreateDirectory(Path.Combine(dataDir, "logs"));

            string bundledNode = Path.Combine(appDir, "bin", "node.exe");
            nodeExe = File.Exists(bundledNode) ? bundledNode : "node.exe";

            Icon appIcon = SystemIcons.Shield;
            try
            {
                appIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath) ?? SystemIcons.Shield;
            }
            catch { }

            ContextMenuStrip menu = new ContextMenuStrip();
            statusItem = new ToolStripMenuItem("Status: Iniciando servicos...");
            statusItem.Enabled = false;
            menu.Items.Add(statusItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("Abrir NetVigia (http://localhost:8095)", null, (s, e) => Program.OpenBrowser());
            menu.Items.Add("Abrir Pasta de Dados / Gravacoes", null, (s, e) => OpenDataFolder());
            menu.Items.Add("Abrir Pasta de Logs", null, (s, e) => OpenLogsFolder());
            menu.Items.Add(new ToolStripSeparator());

            autoStartItem = new ToolStripMenuItem("Iniciar com o Windows");
            autoStartItem.CheckOnClick = true;
            autoStartItem.Checked = IsAutoStartEnabled();
            autoStartItem.Click += (s, e) => SetAutoStart(autoStartItem.Checked);
            menu.Items.Add(autoStartItem);

            menu.Items.Add("Reiniciar Servidor", null, (s, e) => RestartServer());
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("Sair (Encerrar NVR)", null, (s, e) => ExitApplication());

            trayIcon = new NotifyIcon
            {
                Icon = appIcon,
                Text = "NetVigia NVR 2.0 (Iniciando)",
                ContextMenuStrip = menu,
                Visible = true
            };
            trayIcon.DoubleClick += (s, e) => Program.OpenBrowser();

            StartServer();

            healthTimer = new System.Threading.Timer(_ => UpdateServiceStatus(), null, 3000, 5000);

            if (!startMinimized)
            {
                ThreadPool.QueueUserWorkItem(_ =>
                {
                    WaitForServerAndOpen();
                });
            }
        }

        private static string ResolveDataDir(string baseDir)
        {
            string envDir = Environment.GetEnvironmentVariable("NVR_DATA_DIR");
            if (!string.IsNullOrWhiteSpace(envDir)) return envDir;

            string progFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            string progFilesX86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
            bool inProgramFiles =
                (!string.IsNullOrEmpty(progFiles) && baseDir.StartsWith(progFiles, StringComparison.OrdinalIgnoreCase)) ||
                (!string.IsNullOrEmpty(progFilesX86) && baseDir.StartsWith(progFilesX86, StringComparison.OrdinalIgnoreCase));

            if (inProgramFiles)
            {
                return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "NetVigia");
            }
            return baseDir;
        }

        private bool IsHttpServerUp()
        {
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:8095/login.html");
                req.Timeout = 1200;
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    return ((int)resp.StatusCode == 200);
                }
            }
            catch
            {
                return false;
            }
        }

        private int GetLiveBootNodePid()
        {
            try
            {
                string pidPath = Path.Combine(dataDir, ".netvigia-server.pid");
                if (!File.Exists(pidPath)) return 0;
                int pid;
                if (!int.TryParse(File.ReadAllText(pidPath).Trim(), out pid) || pid <= 0) return 0;
                if (nodeProc != null && nodeProc.Id == pid) return 0;
                Process p = Process.GetProcessById(pid);
                if (string.Equals(p.ProcessName, "node", StringComparison.OrdinalIgnoreCase))
                {
                    return pid;
                }
            }
            catch { }
            return 0;
        }

        private void StartServer()
        {
            if (exiting) return;
            if (IsHttpServerUp() || GetLiveBootNodePid() > 0)
            {
                externalServerAdopted = true;
                return;
            }
            externalServerAdopted = false;
            try
            {
                string stopFlag = Path.Combine(dataDir, ".netvigia-stop");
                if (File.Exists(stopFlag)) File.Delete(stopFlag);

                string logPath = Path.Combine(dataDir, "logs", "netvigia-server.log");
                if (File.Exists(logPath) && new FileInfo(logPath).Length > 5 * 1024 * 1024)
                {
                    File.Delete(logPath);
                }

                ProcessStartInfo psi = new ProcessStartInfo
                {
                    FileName = nodeExe,
                    Arguments = "server.js",
                    WorkingDirectory = appDir,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true
                };
                psi.EnvironmentVariables["NVR_DATA_DIR"] = dataDir;
                psi.EnvironmentVariables["PORT"] = "8095";

                nodeProc = new Process { StartInfo = psi, EnableRaisingEvents = true };
                StreamWriter logWriter = new StreamWriter(logPath, true);
                logWriter.AutoFlush = true;

                nodeProc.OutputDataReceived += (s, e) => {
                    if (e.Data != null) { try { logWriter.WriteLine(e.Data); } catch { } }
                };
                nodeProc.ErrorDataReceived += (s, e) => {
                    if (e.Data != null) { try { logWriter.WriteLine("[ERR] " + e.Data); } catch { } }
                };
                nodeProc.Exited += (s, e) => {
                    try { logWriter.Dispose(); } catch { }
                    if (!exiting)
                    {
                        Thread.Sleep(2500);
                        if (!exiting) StartServer();
                    }
                };

                nodeProc.Start();
                nodeProc.BeginOutputReadLine();
                nodeProc.BeginErrorReadLine();
            }
            catch (Exception ex)
            {
                MessageBox.Show("Erro ao iniciar NetVigia: " + ex.Message, "NetVigia NVR", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        private void WaitForServerAndOpen()
        {
            for (int i = 0; i < 20; i++)
            {
                if (exiting) return;
                try
                {
                    HttpWebRequest req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:8095/login.html");
                    req.Timeout = 1000;
                    using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                    {
                        if ((int)resp.StatusCode == 200)
                        {
                            Program.OpenBrowser();
                            return;
                        }
                    }
                }
                catch { }
                Thread.Sleep(350);
            }
            Program.OpenBrowser();
        }

        private void StopServerGracefully()
        {
            bool hasExternal = externalServerAdopted || GetLiveBootNodePid() > 0;
            if (nodeProc == null && !hasExternal) return;
            try
            {
                string stopFlag = Path.Combine(dataDir, ".netvigia-stop");
                File.WriteAllText(stopFlag, "stop");

                if (nodeProc != null && !nodeProc.HasExited)
                {
                    if (!nodeProc.WaitForExit(7000))
                    {
                        Process killProc = Process.Start(new ProcessStartInfo
                        {
                            FileName = "taskkill.exe",
                            Arguments = "/PID " + nodeProc.Id + " /T /F",
                            UseShellExecute = false,
                            CreateNoWindow = true
                        });
                        if (killProc != null) killProc.WaitForExit(3000);
                    }
                }
                else if (hasExternal)
                {
                    for (int i = 0; i < 14; i++)
                    {
                        if (!IsHttpServerUp() && GetLiveBootNodePid() == 0) break;
                        Thread.Sleep(500);
                    }
                }
            }
            catch { }
            nodeProc = null;
            externalServerAdopted = false;
        }

        private bool IsMediamtxRunningForApp()
        {
            try
            {
                Process[] procs = Process.GetProcessesByName("mediamtx");
                foreach (Process p in procs)
                {
                    try
                    {
                        if (!p.HasExited)
                        {
                            string path = p.MainModule != null ? p.MainModule.FileName : "";
                            if (string.IsNullOrEmpty(path) || path.StartsWith(appDir, StringComparison.OrdinalIgnoreCase))
                            {
                                return true;
                            }
                        }
                    }
                    catch { return true; }
                }
            }
            catch { }
            return false;
        }

        private void UpdateServiceStatus()
        {
            if (exiting) return;
            bool ownNodeUp = false;
            try { ownNodeUp = nodeProc != null && !nodeProc.HasExited; } catch { }
            bool bootNodeUp = !ownNodeUp && GetLiveBootNodePid() > 0;
            bool webUp = IsHttpServerUp();
            bool nodeUp = ownNodeUp || bootNodeUp || webUp;

            if (externalServerAdopted && !webUp && GetLiveBootNodePid() == 0)
            {
                externalServerAdopted = false;
                StartServer();
            }

            bool mtxUp = IsMediamtxRunningForApp();
            string statusText;
            string tipText;
            if (webUp && mtxUp)
            {
                statusText = "Status: Online (Node + MediaMTX)";
                tipText = "NetVigia NVR 2.0 • Online (WebRTC OK)";
            }
            else if (webUp)
            {
                statusText = "Status: Online (Modo Contingencia HLS)";
                tipText = "NetVigia NVR 2.0 • Online (HLS)";
            }
            else if (nodeUp)
            {
                statusText = "Status: Inicializando servidor...";
                tipText = "NetVigia NVR 2.0 • Inicializando";
            }
            else
            {
                statusText = "Status: Offline (Reiniciando...)";
                tipText = "NetVigia NVR 2.0 • Reiniciando";
            }
            try
            {
                if (trayIcon != null)
                {
                    trayIcon.Text = tipText.Length > 63 ? tipText.Substring(0, 63) : tipText;
                    if (trayIcon.ContextMenuStrip != null && !trayIcon.ContextMenuStrip.IsDisposed)
                    {
                        trayIcon.ContextMenuStrip.BeginInvoke((MethodInvoker)delegate
                        {
                            statusItem.Text = statusText;
                        });
                    }
                }
            }
            catch { }
        }

        private void RestartServer()
        {
            ThreadPool.QueueUserWorkItem(_ =>
            {
                exiting = true;
                StopServerGracefully();
                exiting = false;
                StartServer();
            });
        }

        private void OpenDataFolder()
        {
            try
            {
                Process.Start(new ProcessStartInfo(dataDir) { UseShellExecute = true });
            }
            catch { }
        }

        private void OpenLogsFolder()
        {
            try
            {
                string logsDir = Path.Combine(dataDir, "logs");
                Directory.CreateDirectory(logsDir);
                Process.Start(new ProcessStartInfo(logsDir) { UseShellExecute = true });
            }
            catch { }
        }

        private bool IsAutoStartEnabled()
        {
            try
            {
                using (RegistryKey rkCu = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run", false))
                {
                    if (rkCu != null && rkCu.GetValue("NetVigiaNVR") != null) return true;
                }
                using (RegistryKey rkLm = Registry.LocalMachine.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run", false))
                {
                    if (rkLm != null && rkLm.GetValue("NetVigiaNVR") != null) return true;
                }
                return false;
            }
            catch { return false; }
        }

        private void SetAutoStart(bool enable)
        {
            try
            {
                using (RegistryKey rk = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run", true))
                {
                    if (rk != null)
                    {
                        if (enable)
                            rk.SetValue("NetVigiaNVR", "\"" + Application.ExecutablePath + "\" --minimized");
                        else
                            rk.DeleteValue("NetVigiaNVR", false);
                    }
                }
            }
            catch { }
        }

        private void ExitApplication()
        {
            exiting = true;
            try { if (healthTimer != null) healthTimer.Dispose(); } catch { }
            trayIcon.Visible = false;
            StopServerGracefully();
            trayIcon.Dispose();
            Application.Exit();
        }
    }
}
