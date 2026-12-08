using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Text;
using System.Threading;

[assembly: AssemblyTitle("WebSlicer Agent")]
[assembly: AssemblyDescription("WebSlicer Agent — Local 3D printer bridge, system tray & AI monitor")]
[assembly: AssemblyCompany("WebSlicer")]
[assembly: AssemblyProduct("WebSlicer Agent")]
[assembly: AssemblyVersion("2.0.0.0")]
[assembly: AssemblyFileVersion("2.0.0.0")]

namespace WebSlicerAgentLauncher
{
    internal static class Program
    {
        private static int Main(string[] args)
        {
            bool createdNew;
            using (var mutex = new Mutex(true, "Local\\WebSlicerAgentSingleton", out createdNew))
            {
                if (!createdNew)
                {
                    try
                    {
                        Process.Start(new ProcessStartInfo
                        {
                            FileName = "http://127.0.0.1:31337/monitor",
                            UseShellExecute = true
                        });
                    }
                    catch { }
                    return 0;
                }

                string baseDir = AppDomain.CurrentDomain.BaseDirectory;
                string nodeExe = Path.Combine(baseDir, "runtime", "node.exe");
                string appDir = Path.Combine(baseDir, "app");
                string entryScript = Path.Combine(appDir, "src", "index.js");

                if (!File.Exists(nodeExe) || !File.Exists(entryScript))
                {
                    return 1;
                }

                string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                string logDir = Path.Combine(localAppData, "WebSlicer Agent", "logs");
                Directory.CreateDirectory(logDir);
                string logPath = Path.Combine(logDir, "agent.log");

                try
                {
                    var info = new FileInfo(logPath);
                    if (info.Exists && info.Length > 5 * 1024 * 1024)
                    {
                        string rotated = Path.Combine(logDir, "agent.log.1");
                        if (File.Exists(rotated)) File.Delete(rotated);
                        File.Move(logPath, rotated);
                    }
                }
                catch { }

                var argBuilder = new StringBuilder();
                argBuilder.Append('"').Append(entryScript).Append('"');
                foreach (string arg in args)
                {
                    argBuilder.Append(' ').Append('"').Append(arg.Replace("\"", "\\\"")).Append('"');
                }

                var psi = new ProcessStartInfo
                {
                    FileName = nodeExe,
                    Arguments = argBuilder.ToString(),
                    WorkingDirectory = appDir,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    StandardOutputEncoding = Encoding.UTF8,
                    StandardErrorEncoding = Encoding.UTF8
                };

                object logLock = new object();
                using (var logWriter = new StreamWriter(logPath, true, Encoding.UTF8) { AutoFlush = true })
                using (var proc = new Process { StartInfo = psi })
                {
                    proc.OutputDataReceived += (s, e) =>
                    {
                        if (e.Data == null) return;
                        lock (logLock)
                        {
                            try { logWriter.WriteLine(e.Data); } catch { }
                        }
                    };
                    proc.ErrorDataReceived += (s, e) =>
                    {
                        if (e.Data == null) return;
                        lock (logLock)
                        {
                            try { logWriter.WriteLine("[ERR] " + e.Data); } catch { }
                        }
                    };

                    proc.Start();
                    proc.BeginOutputReadLine();
                    proc.BeginErrorReadLine();
                    proc.WaitForExit();
                    return proc.ExitCode;
                }
            }
        }
    }
}
