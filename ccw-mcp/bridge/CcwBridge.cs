// CcwBridge - thin JSON command bridge over Rockwell's CCW Automation Interface (RA.CCW.AutomationInterface).
// Usage:  CcwBridge.exe <command> <solutionPath.ccwsln>   (JSON arguments on stdin, JSON result on stdout)
// Built for .NET Framework 4.x / x86 with csc.exe (C# 5 syntax only). See build.ps1.
using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Web.Script.Serialization;

static class Program
{
    static readonly string CcwDir = Environment.GetEnvironmentVariable("CCW_INSTALL_DIR")
        ?? @"C:\Program Files (x86)\Rockwell Automation\CCW";
    static string[] ProbeDirs;
    static readonly System.Diagnostics.Stopwatch Clock = System.Diagnostics.Stopwatch.StartNew();
    static readonly bool Tracing = Environment.GetEnvironmentVariable("CCW_BRIDGE_TRACE") == "1";
    // Timing trace on stderr (CCW_BRIDGE_TRACE=1): "@@T <ms> <label>".
    internal static void T(string label) { if (Tracing) { Console.Error.WriteLine("@@T " + Clock.ElapsedMilliseconds + " " + label); Console.Error.Flush(); } }

    [STAThread]
    static int Main(string[] args)
    {
        ProbeDirs = new[] { Path.Combine(CcwDir, "AutomationInterface"), Path.Combine(CcwDir, "PackagesToLoad"), CcwDir };
        AppDomain.CurrentDomain.AssemblyResolve += (s, e) =>
        {
            var n = new AssemblyName(e.Name).Name;
            foreach (var d in ProbeDirs)
            {
                var p = Path.Combine(d, n + ".dll");
                if (File.Exists(p)) return Assembly.LoadFrom(p);
            }
            return null;
        };
        // CCW writes progress chatter to Console; keep stdout clean for our JSON.
        var realOut = Console.Out;
        Console.SetOut(TextWriter.Null);
        var ser = new JavaScriptSerializer { MaxJsonLength = int.MaxValue, RecursionLimit = 256 };
        object result;
        int code = 0;
        if (args.Length > 0 && args[0] == "serve") return Serve(realOut, ser);
        try
        {
            if (args.Length < 1) throw new ArgumentException("usage: CcwBridge <command> [solution.ccwsln]  (JSON args on stdin)");
            string input = Console.IsInputRedirected ? Console.In.ReadToEnd() : "";
            var a = string.IsNullOrWhiteSpace(input) ? new Dictionary<string, object>() : ser.Deserialize<Dictionary<string, object>>(input);
            result = new Dictionary<string, object> { { "ok", true }, { "result", Commands.Run(args[0], args.Length > 1 ? args[1] : null, a) } };
        }
        catch (Exception ex)
        {
            code = 1;
            result = new Dictionary<string, object> { { "ok", false }, { "error", Describe(ex) } };
        }
        realOut.WriteLine("@@CCWBRIDGE@@" + ser.Serialize(result));
        realOut.Flush();
        T("result written");
        // Close AFTER the result is out: CCW's PanelView designer sometimes crashes natively while shutting
        // down (AccessViolationException in AxDTBridge.Shutdown) - by then all work (and any Save) is done.
        Commands.CloseOpenSolution();
        T("closed");
        return code;
    }

    // Long-lived mode (bridge.mjs keeps one per kind): one JSON request per stdin line
    //   {"id", "cmd", "sln", "args", "keepOpen", "discard": "close"|"exit"}
    // -> one "@@CCWBRIDGE@@{id, ok, result|error, kept}" line each. Booting CCW's CAM environment costs ~30 s
    // once per process; after that a controller solution opens in ~1.5 s, so calls stay fast without holding
    // anything open. keepOpen keeps the solution open for the next request with the same sln (PanelView:
    // its open/close alone cost ~12 s) - but only when memory still equals disk (hmi-dump, or an hmi-apply
    // that saved). Anything else (dry runs, schema probes, errors) left unsaved edits in memory: the solution
    // is then closed, or with discard:"exit" the process exits at once (PanelView Close() takes ~9 s; the
    // throwaway copy on disk is untouched, so nothing is lost). Exits on stdin EOF or {"cmd":"exit"}.
    static int Serve(TextWriter realOut, JavaScriptSerializer ser)
    {
        realOut.WriteLine("@@CCWBRIDGE@@" + ser.Serialize(new Dictionary<string, object> { { "ready", true }, { "pid", System.Diagnostics.Process.GetCurrentProcess().Id } }));
        realOut.Flush();
        string line;
        while ((line = Console.In.ReadLine()) != null)
        {
            if (string.IsNullOrWhiteSpace(line)) continue;
            object id = null;
            string sln = null, cmd = null, discard = "close";
            Dictionary<string, object> res;
            bool keep = false;
            try
            {
                var req = ser.Deserialize<Dictionary<string, object>>(line);
                object v;
                if (req.TryGetValue("id", out v)) id = v;
                cmd = req.TryGetValue("cmd", out v) ? Convert.ToString(v) : null;
                if (cmd == "exit") break;
                sln = req.TryGetValue("sln", out v) && v != null ? Convert.ToString(v) : null;
                var a = req.TryGetValue("args", out v) ? v as Dictionary<string, object> : null;
                keep = req.TryGetValue("keepOpen", out v) && v != null && Convert.ToBoolean(v);
                if (req.TryGetValue("discard", out v) && v != null) discard = Convert.ToString(v);
                T("request " + cmd);
                var result = Commands.Run(cmd, sln, a ?? new Dictionary<string, object>());
                var rd = result as Dictionary<string, object>;
                object saved = null;
                bool clean = cmd == "warm" || cmd == "hmi-dump" || (cmd == "hmi-apply" && rd != null && rd.TryGetValue("saved", out saved) && true.Equals(saved));
                keep = keep && clean;
                res = new Dictionary<string, object> { { "id", id }, { "ok", true }, { "result", result } };
            }
            catch (Exception ex)
            {
                keep = false;
                res = new Dictionary<string, object> { { "id", id }, { "ok", false }, { "error", Describe(ex) } };
            }
            bool exit = !keep && discard == "exit" && Commands.HasOpenSolution;
            res["kept"] = keep && Commands.HasOpenSolution;
            if (exit) res["exiting"] = true;
            realOut.WriteLine("@@CCWBRIDGE@@" + ser.Serialize(res));
            realOut.Flush();
            T("result written");
            if (exit) { T("discarding by exit"); System.Diagnostics.Process.GetCurrentProcess().Kill(); }
            if (!keep && Commands.HasOpenSolution) { Commands.CloseOpenSolution(); T("closed"); ReleaseLock(sln); }
        }
        Commands.CloseOpenSolution();
        return 0;
    }

    // Close() on a solution with a PanelView project leaves its UserAccess.CCW.tmp behind (a one-shot process
    // never noticed: it exits). The bridge only ever opens staged copies, so the stale lock is ours to remove.
    static void ReleaseLock(string sln)
    {
        if (string.IsNullOrEmpty(sln)) return;
        var lk = Path.Combine(Path.GetDirectoryName(sln), "UserAccess.CCW.tmp");
        try { if (File.Exists(lk)) File.Delete(lk); } catch { }
    }

    internal static List<string> Describe(Exception ex)
    {
        var list = new List<string>();
        Walk(ex, list, 0);
        return list;
    }

    static void Walk(Exception ex, List<string> list, int depth)
    {
        if (ex == null || depth > 8) return;
        if (!(ex is TargetInvocationException)) list.Add(ex.GetType().Name + ": " + ex.Message);
        var ip = ex.GetType().GetProperty("InnerExceptions");
        if (ip != null)
        {
            var inner = ip.GetValue(ex, null) as IEnumerable;
            if (inner != null) foreach (var ie in inner) Walk(ie as Exception, list, depth + 1);
        }
        Walk(ex.InnerException, list, depth + 1);
    }
}

static class Commands
{
    // Separate class so the AI types are only JIT-resolved after the AssemblyResolve hook exists.
    [MethodImpl(MethodImplOptions.NoInlining)]
    public static object Run(string cmd, string sln, Dictionary<string, object> a)
    {
        if (cmd == "ping") return new Dictionary<string, object> { { "bridge", "ok" }, { "clr", Environment.Version.ToString() }, { "x86", IntPtr.Size == 4 } };
        if (cmd == "catalog") return Catalog();
        if (cmd == "build") return GuiBuild.Run(sln, a); // drives the CCW GUI; never opens the Automation Interface
        if (sln == null) throw new ArgumentException("solution path required");

        RA.CCW.AutomationInterface.Types.ICcwSolution solution = OpenSolution as RA.CCW.AutomationInterface.Types.ICcwSolution;
        if (solution != null && !string.Equals(OpenSolutionPath, sln, StringComparison.OrdinalIgnoreCase)) { CloseOpenSolution(); solution = null; }
        if (solution == null)
        {
            solution = RA.CCW.AutomationInterface.AIFactory.Instance.OpenCcwSolution(sln, Bool(a, "strict", true));
            OpenSolution = solution;
            OpenSolutionPath = sln;
            Program.T("opened");
        }
        else Program.T("reused open solution");
        if (cmd == "warm") return "open";
        {
            switch (cmd)
            {
                case "info": return Info(solution);
                case "get-config": return GetConfig(Micro(solution), Str(a, "section", null));
                case "set-config": return SetConfig(solution, Micro(solution), Str(a, "section", null), Dict(a, "values"));
                case "create-variable": return CreateVariable(solution, a);
                case "create-variables": return CreateVariables(solution, a);
                case "delete-variable":
                    Aam(solution).DeleteVariable(Str(a, "pou", ""), Req(a, "name"));
                    return SaveAnd(solution, "deleted " + Req(a, "name"));
                case "create-struct":
                    {
                        var fields = new List<Tuple<string, string>>();
                        foreach (var f in List(a, "fields"))
                        {
                            var d = (Dictionary<string, object>)f;
                            fields.Add(Tuple.Create(Req(d, "name"), Req(d, "type")));
                        }
                        Aam(solution).CreateStructureType(Req(a, "name"), fields);
                        return SaveAnd(solution, "created structure " + Req(a, "name"));
                    }
                case "create-array":
                    Aam(solution).CreateArrayType(Req(a, "name"), Req(a, "type"), Dims(a));
                    return SaveAnd(solution, "created array type " + Req(a, "name"));
                case "create-define":
                    Aam(solution).CreateDefineWord(Req(a, "name"), Req(a, "value"));
                    return SaveAnd(solution, "created define " + Req(a, "name"));
                case "import-program":
                    Aam(solution).XmlImportProgram(Req(a, "file"), Req(a, "pou"), Lang(a));
                    return SaveAnd(solution, "imported program " + Req(a, "pou"));
                case "import-udfb":
                    Aam(solution).XmlImportUDFB(Req(a, "file"), Req(a, "pou"), Lang(a));
                    return SaveAnd(solution, "imported UDFB " + Req(a, "pou"));
                case "import-datatypes":
                    Aam(solution).XmlImportDataTypes(Req(a, "file"));
                    return SaveAnd(solution, "imported data types");
                case "import-controller":
                    Aam(solution).XmlImportController(Req(a, "file"));
                    return SaveAnd(solution, "imported controller xml");
                case "import-pous":
                    Aam(solution).ImportPous(Req(a, "file"), Str(a, "password", null), Bool(a, "replace", false));
                    return SaveAnd(solution, "imported POU exchange file");
                case "hmi-dump": return HmiDump(solution, a);
                case "hmi-schema": return HmiSchema(solution, a);
                case "hmi-apply": return HmiApply(solution, a);
                case "export-pou": return ExportPou(solution, Req(a, "pou"), Req(a, "file"));
                case "import-pou": return ImportPouNative(solution, a);
                case "delete-pou": return DeletePou(solution, Req(a, "pou"));
                default: throw new ArgumentException("unknown command: " + cmd);
            }
        }
    }

    static object OpenSolution;
    static string OpenSolutionPath;
    public static bool HasOpenSolution { get { return OpenSolution != null; } }

    // Called by Main after the result line is written. Catches the corrupted-state exception CCW's PanelView
    // designer can throw on shutdown (needs HandleProcessCorruptedStateExceptions on .NET 4+).
    [System.Runtime.ExceptionServices.HandleProcessCorruptedStateExceptions, System.Security.SecurityCritical]
    [MethodImpl(MethodImplOptions.NoInlining)]
    public static void CloseOpenSolution()
    {
        var s = OpenSolution as RA.CCW.AutomationInterface.Types.ICcwSolution;
        OpenSolution = null;
        OpenSolutionPath = null;
        if (s == null) return;
        try { s.Close(); } catch { }
    }

    // ---------- helpers ----------
    static string Str(Dictionary<string, object> a, string k, string def) { object v; return a != null && a.TryGetValue(k, out v) && v != null ? Convert.ToString(v) : def; }
    static string Req(Dictionary<string, object> a, string k) { var s = Str(a, k, null); if (string.IsNullOrEmpty(s)) throw new ArgumentException("missing argument: " + k); return s; }
    static bool Bool(Dictionary<string, object> a, string k, bool def) { object v; return a != null && a.TryGetValue(k, out v) && v != null ? Convert.ToBoolean(v) : def; }
    static Dictionary<string, object> Dict(Dictionary<string, object> a, string k) { object v; return a.TryGetValue(k, out v) ? v as Dictionary<string, object> : null; }
    static IEnumerable<object> List(Dictionary<string, object> a, string k) { object v; if (a.TryGetValue(k, out v) && v is IEnumerable && !(v is string)) return ((IEnumerable)v).Cast<object>(); return new object[0]; }

    static List<Tuple<uint, uint>> Dims(Dictionary<string, object> a)
    {
        var dims = new List<Tuple<uint, uint>>();
        foreach (var d in List(a, "dimensions"))
        {
            var arr = ((IEnumerable)d).Cast<object>().Select(x => Convert.ToUInt32(x)).ToArray();
            dims.Add(Tuple.Create(arr[0], arr[1]));
        }
        return dims;
    }

    static RA.CCW.AutomationInterface.Micro800.Types.ProgramLanguage Lang(Dictionary<string, object> a)
    {
        return (RA.CCW.AutomationInterface.Micro800.Types.ProgramLanguage)Enum.Parse(
            typeof(RA.CCW.AutomationInterface.Micro800.Types.ProgramLanguage), Str(a, "language", "ST"), true);
    }

    static RA.CCW.AutomationInterface.Micro800.Types.ICcwMicro800Project Micro(RA.CCW.AutomationInterface.Types.ICcwSolution s)
    {
        foreach (var p in s.Projects)
        {
            var m = p as RA.CCW.AutomationInterface.Micro800.Types.ICcwMicro800Project;
            if (m != null) return m;
        }
        throw new InvalidOperationException("solution has no Micro800 controller project");
    }

    static RA.CCW.AutomationInterface.Micro800.Types.IAamProxy Aam(RA.CCW.AutomationInterface.Types.ICcwSolution s)
    {
        return (RA.CCW.AutomationInterface.Micro800.Types.IAamProxy)Micro(s);
    }

    // Saves ONLY the Micro800 project. Never Save() the PanelView project or the solution: the HMI project
    // writes to the absolute folder in Library.pvc, which in a copied/moved solution is the ORIGINAL project.
    static object SaveAnd(RA.CCW.AutomationInterface.Types.ICcwSolution s, string msg)
    {
        ((RA.CCW.AutomationInterface.Types.ICcwProject)Micro(s)).Save();
        return msg;
    }

    // Reflects simple public properties into a dictionary (enums as names).
    static Dictionary<string, object> Props(object o)
    {
        var d = new Dictionary<string, object>();
        if (o == null) return d;
        foreach (var pi in o.GetType().GetProperties(BindingFlags.Public | BindingFlags.Instance))
        {
            if (pi.GetIndexParameters().Length > 0) continue;
            var t = pi.PropertyType;
            if (!(t.IsPrimitive || t.IsEnum || t == typeof(string) || t == typeof(Version) || t == typeof(Guid) || (t.IsArray && t.GetElementType().IsPrimitive))) continue;
            try
            {
                var v = pi.GetValue(o, null);
                if (v is Enum || v is Version || v is Guid) v = v.ToString();
                d[pi.Name] = v;
            }
            catch (Exception ex) { d[pi.Name] = "<error: " + (ex.InnerException ?? ex).Message + ">"; }
        }
        return d;
    }

    static void Apply(object target, Dictionary<string, object> values)
    {
        if (values == null) throw new ArgumentException("missing argument: values");
        foreach (var kv in values)
        {
            var pi = target.GetType().GetProperty(kv.Key, BindingFlags.Public | BindingFlags.Instance | BindingFlags.IgnoreCase);
            if (pi == null || !pi.CanWrite) throw new ArgumentException("unknown or read-only setting: " + kv.Key);
            object v = kv.Value;
            if (pi.PropertyType.IsEnum) v = Enum.Parse(pi.PropertyType, Convert.ToString(v), true);
            else v = Convert.ChangeType(v, pi.PropertyType);
            pi.SetValue(target, v, null);
        }
    }

    // ---------- commands ----------
    static object Catalog()
    {
        var res = new List<object>();
        var prov = RA.CCW.AutomationInterface.AIFactory.Instance.DeviceCatalogProvider;
        var m = prov.GetType().GetMethod("GetDeviceDetailsOfType").MakeGenericMethod(typeof(RA.CCW.AutomationInterface.Types.DeviceInfo.IDeviceData));
        foreach (var d in (IEnumerable)m.Invoke(prov, null)) res.Add(Props(d));
        return res;
    }

    static object Info(RA.CCW.AutomationInterface.Types.ICcwSolution s)
    {
        var projects = new List<object>();
        foreach (var p in s.Projects)
        {
            var d = Props(p);
            d["Type"] = p.GetType().Name;
            var gt = p as RA.CCW.AutomationInterface.GraphicTerminal.Types.ICcwGraphicTerminalProject;
            if (gt != null)
            {
                d["ChaFilePath"] = gt.ChaFilePath;
                d["ChaFileExists"] = File.Exists(gt.ChaFilePath);
                d["GraphicTerminal"] = Props(gt.GraphicTerminalData);
            }
            var m = p as RA.CCW.AutomationInterface.Micro800.Types.ICcwMicro800Project;
            if (m != null)
            {
                d["Controller"] = Props(m.ConfigurationManager.GetControllerGeneralSettings());
                d["ControllerData"] = Props(m.ConfigurationManager.Micro800DataProvider.GetControllerData());
            }
            projects.Add(d);
        }
        return new Dictionary<string, object> { { "SolutionName", s.SolutionName }, { "SolutionPath", s.SolutionPath }, { "Projects", projects } };
    }

    delegate object Getter();
    static Dictionary<string, Getter> Sections(RA.CCW.AutomationInterface.Micro800.Types.ICcwMicro800Project m)
    {
        var c = m.ConfigurationManager;
        return new Dictionary<string, Getter>(StringComparer.OrdinalIgnoreCase)
        {
            { "general", () => c.GetControllerGeneralSettings() },
            { "tcpip", () => c.GetTcpIpSettings() },
            { "ethernet", () => c.GetEthernetSettings() },
            { "startup", () => c.GetStartupBehavior() },
            { "serial", () => c.GetSerialCommSettings() },
            { "usb", () => c.GetControllerUsbSettings() },
            { "lcd", () => c.GetLcdSettings() },
            { "remoteLcd", () => c.GetRemoteLcdSettings() },
            { "memoryCard", () => c.GetMemoryCardSettings() },
            { "memory", () => c.GetMemorySettings() },
            { "modbusTcpServer", () => c.EthernetConfigurationManager.GetModbusTcpServerSettings() },
            { "downloadSourceCode", () => c.GeneralConfigurationManager.GetDownloadSourceCodeSetting() },
            { "hardFault", () => c.HardFaultConfigurationManager.GetHardFaultAutoRestartSetting() },
            { "allowRtcChangeInRun", () => c.RtcConfigurationManager.GetAllowRtcChangedInRunModeSetting() },
            { "firmwareRtc", () => c.RtcConfigurationManager.GetEnableFirmwareRtcSetting() },
        };
    }

    static object GetConfig(RA.CCW.AutomationInterface.Micro800.Types.ICcwMicro800Project m, string section)
    {
        var res = new Dictionary<string, object>();
        foreach (var kv in Sections(m))
        {
            if (section != null && !string.Equals(section, kv.Key, StringComparison.OrdinalIgnoreCase)) continue;
            try { res[kv.Key] = Props(kv.Value()); }
            catch (Exception ex) { res[kv.Key] = new Dictionary<string, object> { { "error", Program.Describe(ex) } }; }
        }
        return res;
    }

    static object SetConfig(RA.CCW.AutomationInterface.Types.ICcwSolution s, RA.CCW.AutomationInterface.Micro800.Types.ICcwMicro800Project m, string section, Dictionary<string, object> values)
    {
        if (section == null) throw new ArgumentException("missing argument: section");
        var secs = Sections(m);
        if (!secs.ContainsKey(section)) throw new ArgumentException("unknown section: " + section + " (valid: " + string.Join(", ", secs.Keys) + ")");
        var obj = secs[section]();
        Apply(obj, values);
        var c = m.ConfigurationManager;
        switch (section.ToLowerInvariant())
        {
            case "general": c.SetupControllerInfo((dynamic)obj); break;
            case "tcpip": c.SetupTcpIp((dynamic)obj); break;
            case "ethernet": c.SetupEthernet((dynamic)obj); break;
            case "startup": c.SetupStartupBehavior((dynamic)obj); break;
            case "serial": c.SetupSerialPort((dynamic)obj); break;
            case "usb": c.SetupControllerUsbSettings((dynamic)obj); break;
            case "lcd": c.SetupLcd((dynamic)obj); break;
            case "remotelcd": c.SetupRemoteLcd((dynamic)obj); break;
            case "memorycard": c.SetupMemoryCard((dynamic)obj); break;
            case "memory": c.SetupMemory((dynamic)obj); break;
            case "modbustcpserver": c.EthernetConfigurationManager.SetupModbusTcpServerSettings((dynamic)obj); break;
            case "downloadsourcecode": c.GeneralConfigurationManager.SetupDownloadSourceCodeSetting((dynamic)obj); break;
            case "hardfault": c.HardFaultConfigurationManager.SetupHardFaultAutoRestartSetting((dynamic)obj); break;
            case "allowrtcchangeinrun": c.RtcConfigurationManager.SetupAllowRtcChangedInRunModeSetting((dynamic)obj); break;
            case "firmwarertc": c.RtcConfigurationManager.SetupEnableFirmwareRtcSetting((dynamic)obj); break;
        }
        SaveAnd(s, "");
        return new Dictionary<string, object> { { "section", section }, { "now", Props(secs[section]()) } };
    }

    static object CreateVariable(RA.CCW.AutomationInterface.Types.ICcwSolution s, Dictionary<string, object> a)
    {
        var V = typeof(RA.CCW.AutomationInterface.Micro800.Types.Variable.Directions);
        var dir = (RA.CCW.AutomationInterface.Micro800.Types.Variable.Directions)Enum.Parse(V, Str(a, "direction", "Var"), true);
        var acc = (RA.CCW.AutomationInterface.Micro800.Types.Variable.AccessRights)Enum.Parse(typeof(RA.CCW.AutomationInterface.Micro800.Types.Variable.AccessRights), Str(a, "access", "ReadWrite"), true);
        var mod = (RA.CCW.AutomationInterface.Micro800.Types.Variable.Modifiers)Enum.Parse(typeof(RA.CCW.AutomationInterface.Micro800.Types.Variable.Modifiers), Str(a, "modifier", "NonRetain"), true);
        var v = Aam(s).CreateVariable(Str(a, "pou", ""), Req(a, "name"), Req(a, "type"), Dims(a), dir, acc, mod, Convert.ToUInt32(Str(a, "stringSize", "0")));
        if (v != null && v.Modifiers != mod) v.Modifiers = mod;
        SaveAnd(s, "");
        return Props(v);
    }

    // Creates many variables with one open/save of the solution.
    // Each item takes the same keys as create-variable; a failing item is reported and the rest still run.
    static object CreateVariables(RA.CCW.AutomationInterface.Types.ICcwSolution s, Dictionary<string, object> a)
    {
        var created = new List<string>();
        var errors = new List<object>();
        foreach (var o in List(a, "variables"))
        {
            var d = (Dictionary<string, object>)o;
            try
            {
                var dir = (RA.CCW.AutomationInterface.Micro800.Types.Variable.Directions)Enum.Parse(typeof(RA.CCW.AutomationInterface.Micro800.Types.Variable.Directions), Str(d, "direction", "Var"), true);
                var acc = (RA.CCW.AutomationInterface.Micro800.Types.Variable.AccessRights)Enum.Parse(typeof(RA.CCW.AutomationInterface.Micro800.Types.Variable.AccessRights), Str(d, "access", "ReadWrite"), true);
                var mod = (RA.CCW.AutomationInterface.Micro800.Types.Variable.Modifiers)Enum.Parse(typeof(RA.CCW.AutomationInterface.Micro800.Types.Variable.Modifiers), Str(d, "modifier", "NonRetain"), true);
                var v = Aam(s).CreateVariable(Str(d, "pou", Str(a, "pou", "")), Req(d, "name"), Req(d, "type"), Dims(d), dir, acc, mod, Convert.ToUInt32(Str(d, "stringSize", "0")));
                // CreateVariable ignores the modifier argument; setting it on the returned object is what sticks.
                if (v != null && v.Modifiers != mod) v.Modifiers = mod;
                created.Add(Req(d, "name"));
            }
            catch (Exception e)
            {
                errors.Add(new Dictionary<string, object> { { "name", Str(d, "name", "?") }, { "error", (e.InnerException ?? e).Message } });
            }
        }
        if (created.Count > 0) SaveAnd(s, "");
        return new Dictionary<string, object> { { "created", created }, { "errors", errors } };
    }

    // Serializes one POU to CCW's native ACF XML (the same format XmlImportProgram/XmlImportUDFB consume).
    // Uses non-public members of CcwMicro800Project - the public AI has import but no export.
    static object ExportPou(RA.CCW.AutomationInterface.Types.ICcwSolution s, string pouName, string file)
    {
        var proj = Micro(s);
        var bf = BindingFlags.NonPublic | BindingFlags.Static | BindingFlags.Instance;
        var res = proj.GetType().GetField("_cam5Resource", bf).GetValue(proj);
        var svc = res.GetType().GetMethod("GetXmlDataImporter", bf).Invoke(res, null);
        var acfRes = proj.GetType().GetProperty("AcfResource", bf).GetValue(proj, null);
        object pou = null;
        var names = new List<string>();
        foreach (var p in (IEnumerable)((dynamic)acfRes).Pous)
        {
            string n = ((dynamic)p).Name;
            names.Add(n);
            if (string.Equals(n, pouName, StringComparison.OrdinalIgnoreCase)) pou = p;
        }
        if (pou == null) throw new ArgumentException("POU not found: " + pouName + " (have: " + string.Join(", ", names) + ")");
        var optType = proj.GetType().Assembly.GetType("RA.CCW.AutomationInterface.Micro800.XmlServiceOption");
        // XmlServiceOption is internal, so set it through reflection rather than dynamic.
        var opt = Activator.CreateInstance(optType, true);
        var full = Path.GetFullPath(file);
        optType.GetProperty("FilePath").SetValue(opt, full, null);
        optType.GetProperty("IsIncludingAnnex").SetValue(opt, true, null);
        optType.GetProperty("Recursive").SetValue(opt, true, null);
        optType.GetProperty("PreserveIdentity").SetValue(opt, false, null);
        svc.GetType().GetInterfaces().First(i => i.Name == "IAcfPortControllerService")
            .GetMethod("Serialize").Invoke(svc, new object[] { pou, opt });
        var msgs = new List<string>();
        foreach (var m in (IEnumerable)optType.GetProperty("Messages").GetValue(opt, null)) msgs.Add(Convert.ToString(m));
        return new Dictionary<string, object> { { "file", full }, { "exists", File.Exists(full) }, { "messages", msgs } };
    }

    // Imports a POU from native ACF XML (as produced by export-pou). Mirrors CcwMicro800Project.XmlImportProgram,
    // but with Recursive=true / IsIncludingAnnex=true - the stock AI method uses Recursive=false, which silently
    // drops the variables and body and leaves an empty POU.
    static object ImportPouNative(RA.CCW.AutomationInterface.Types.ICcwSolution s, Dictionary<string, object> a)
    {
        var file = Path.GetFullPath(Req(a, "file"));
        var doc = System.Xml.Linq.XDocument.Load(file);
        var root = doc.Root;
        if (root == null || root.Name.LocalName != "Pou") throw new ArgumentException("not a CCW POU xml file (root must be <Pou>)");
        string name = Str(a, "pou", null) ?? (string)root.Attribute("Name");
        string lang = Str(a, "language", null) ?? (string)root.Attribute("Language") ?? "ST";
        string kind = Str(a, "kind", null);
        if (kind == null)
        {
            if (root.Element("FunctionBlock") != null) kind = "functionBlock";
            else if (root.Element("Function") != null) kind = "function";
            else kind = "program";
        }
        bool replace = Bool(a, "replace", false);

        // With IsIncludingAnnex the body is read from a sidecar "<xml base name>.stf", not from <PouBody>.
        // Stage a copy in temp and write the sidecar from the CDATA body when the caller did not provide one.
        var stage = Path.Combine(Path.GetTempPath(), "ccw-mcp-import-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(stage);
        var staged = Path.Combine(stage, name + ".xml");
        File.Copy(file, staged);
        var sidecar = Path.ChangeExtension(file, ".stf");
        var body = root.Element("PouBody");
        if (File.Exists(sidecar)) File.Copy(sidecar, Path.ChangeExtension(staged, ".stf"));
        else if (body != null) File.WriteAllText(Path.ChangeExtension(staged, ".stf"), body.Value);
        foreach (var extra in new[] { ".AcfMlge" })
        {
            var side = Path.ChangeExtension(file, extra);
            if (File.Exists(side)) File.Copy(side, Path.ChangeExtension(staged, extra));
        }
        file = staged;

        var proj = Micro(s);
        var bf = BindingFlags.NonPublic | BindingFlags.Static | BindingFlags.Instance;
        var res = proj.GetType().GetField("_cam5Resource", bf).GetValue(proj);
        var svc = res.GetType().GetMethod("GetXmlDataImporter", bf).Invoke(res, null);
        var acfRes = proj.GetType().GetProperty("AcfResource", bf).GetValue(proj, null);
        var provider = acfRes.GetType().GetInterfaces().First(i => i.Name == "IAcfPouCollectionProvider");
        var pous = provider.GetProperty("Pous").GetValue(acfRes, null);
        object existing = null;
        foreach (var p in (IEnumerable)pous)
            if (string.Equals(PropOf(p, "Name") as string, name, StringComparison.OrdinalIgnoreCase)) existing = p;
        if (existing != null)
        {
            if (!replace) throw new InvalidOperationException("POU already exists: " + name + " (pass replace=true to overwrite)");
            pous.GetType().GetInterfaces().First(i => i.Name.StartsWith("ICollection")).GetMethod("Remove").Invoke(pous, new[] { existing });
        }

        var iec = acfRes.GetType().GetInterfaces().First(i => i.GetMethod("CreateProgram") != null && i.GetMethod("CreateFunctionBlock") != null);
        string factory = kind.ToLowerInvariant() == "functionblock" ? "CreateFunctionBlock" : kind.ToLowerInvariant() == "function" ? "CreateFunction" : "CreateProgram";
        var pou = iec.GetMethod(factory).Invoke(acfRes, null);
        SetPropOf(pou, "Name", name);
        SetPropOf(pou, "Language", lang);
        pous.GetType().GetInterfaces().First(i => i.Name.StartsWith("ICollection")).GetMethod("Add").Invoke(pous, new[] { pou });

        var optType = proj.GetType().Assembly.GetType("RA.CCW.AutomationInterface.Micro800.XmlServiceOption");
        var opt = Activator.CreateInstance(optType, true);
        optType.GetProperty("FilePath").SetValue(opt, file, null);
        optType.GetProperty("IsIncludingAnnex").SetValue(opt, true, null);
        optType.GetProperty("Recursive").SetValue(opt, true, null);
        optType.GetProperty("PreserveIdentity").SetValue(opt, false, null);
        svc.GetType().GetInterfaces().First(i => i.Name == "IAcfPortControllerService")
            .GetMethod("Deserialize").Invoke(svc, new object[] { pou, opt });
        var msgs = new List<string>();
        foreach (var m in (IEnumerable)optType.GetProperty("Messages").GetValue(opt, null)) msgs.Add(Convert.ToString(m));
        SaveAnd(s, "");
        return new Dictionary<string, object> { { "pou", name }, { "kind", kind }, { "language", lang }, { "replaced", existing != null }, { "messages", msgs } };
    }

    static object DeletePou(RA.CCW.AutomationInterface.Types.ICcwSolution s, string name)
    {
        var proj = Micro(s);
        var acfRes = proj.GetType().GetProperty("AcfResource", BindingFlags.NonPublic | BindingFlags.Instance).GetValue(proj, null);
        var pous = acfRes.GetType().GetInterfaces().First(i => i.Name == "IAcfPouCollectionProvider").GetProperty("Pous").GetValue(acfRes, null);
        object target = null;
        foreach (var p in (IEnumerable)pous)
            if (string.Equals(PropOf(p, "Name") as string, name, StringComparison.OrdinalIgnoreCase)) target = p;
        if (target == null) throw new ArgumentException("POU not found: " + name);
        pous.GetType().GetInterfaces().First(i => i.Name.StartsWith("ICollection")).GetMethod("Remove").Invoke(pous, new[] { target });
        return SaveAnd(s, "deleted POU " + name);
    }

    // Property access across the ACF interfaces (properties live on interfaces, often explicitly implemented).
    static PropertyInfo FindProp(object o, string name)
    {
        var pi = o.GetType().GetProperty(name, BindingFlags.Public | BindingFlags.Instance);
        if (pi != null) return pi;
        foreach (var i in o.GetType().GetInterfaces())
        {
            pi = i.GetProperty(name);
            if (pi != null) return pi;
        }
        throw new MissingMemberException(o.GetType().Name, name);
    }
    static object PropOf(object o, string name) { return FindProp(o, name).GetValue(o, null); }
    static void SetPropOf(object o, string name, object value)
    {
        var pi = FindProp(o, name);
        if (pi.PropertyType.IsEnum && value is string) value = Enum.Parse(pi.PropertyType, (string)value, true);
        pi.SetValue(o, value, null);
    }

    static object HmiDump(RA.CCW.AutomationInterface.Types.ICcwSolution s, Dictionary<string, object> a)
    {
        RA.CCW.AutomationInterface.GraphicTerminal.Types.ICcwGraphicTerminalProject gt = null;
        foreach (var p in s.Projects)
        {
            gt = p as RA.CCW.AutomationInterface.GraphicTerminal.Types.ICcwGraphicTerminalProject;
            if (gt != null) break;
        }
        if (gt == null) throw new InvalidOperationException("solution has no PanelView (graphic terminal) project");
        if (!File.Exists(gt.ChaFilePath)) throw new FileNotFoundException("HMI .cha file not found (check Library.pvc path): " + gt.ChaFilePath);
        int maxDepth = Convert.ToInt32(Str(a, "depth", "6"));
        // parts: {managers:[class names], screens:[names]} -> only those subtrees (each LoadData() is exactly the
        // matching subtree of the full dump), plus the order of the top-level managers and of the screens, so
        // bridge.mjs can patch its cached dump after a write instead of re-reading everything (~15 s).
        var parts = Dict(a, "parts");
        if (parts != null)
        {
            var wantMgr = new HashSet<string>(List(parts, "managers").Select(x => Convert.ToString(x)));
            var wantScr = new HashSet<string>(List(parts, "screens").Select(x => Convert.ToString(x)), StringComparer.Ordinal);
            var order = new List<object>();
            var managers = new Dictionary<string, object>();
            var screenOrder = new List<object>();
            var screens = new Dictionary<string, object>();
            foreach (var c in gt.EnumChildren())
            {
                var cls = c.GetType().Name;
                order.Add(cls);
                if (wantMgr.Contains(cls)) managers[cls] = DumpData(c.LoadData(), 1, maxDepth);
                if (c is RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalScreenManager)
                    foreach (var sc in c.EnumChildren())
                    {
                        var name = Convert.ToString(sc.GetProperty("Name"));
                        screenOrder.Add(name);
                        if (wantScr.Contains(name)) screens[name] = DumpData(sc.LoadData(), 2, maxDepth);
                    }
            }
            return new Dictionary<string, object> { { "ChaFilePath", gt.ChaFilePath }, { "Order", order }, { "Managers", managers }, { "ScreenOrder", screenOrder }, { "Screens", screens } };
        }
        var data = DumpData(gt.GetGraphicTerminalProjectData(), 0, maxDepth);
        Program.T("dumped");
        var topOrder = gt.EnumChildren().Select(c => (object)c.GetType().Name).ToList();
        return new Dictionary<string, object> { { "ChaFilePath", gt.ChaFilePath }, { "Order", topOrder }, { "Data", data } };
    }

    static RA.CCW.AutomationInterface.GraphicTerminal.Types.ICcwGraphicTerminalProject Gt(RA.CCW.AutomationInterface.Types.ICcwSolution s)
    {
        foreach (var p in s.Projects)
        {
            var gt = p as RA.CCW.AutomationInterface.GraphicTerminal.Types.ICcwGraphicTerminalProject;
            if (gt != null)
            {
                if (!File.Exists(gt.ChaFilePath)) throw new FileNotFoundException("HMI .cha file not found (check Library.pvc path): " + gt.ChaFilePath);
                return gt;
            }
        }
        throw new InvalidOperationException("solution has no PanelView (graphic terminal) project");
    }

    // GraphicTerminal.Types interfaces an object implements (its "role": screen manager, tag manager, ...).
    static List<string> GtInterfaces(object o)
    {
        return o.GetType().GetInterfaces().Where(i => i.Namespace == "RA.CCW.AutomationInterface.GraphicTerminal.Types")
            .Select(i => i.Name).Where(n => n != "IGraphicTerminalTypeBase").OrderBy(n => n).ToList();
    }

    static List<object> PropList(RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalTypeBase t, bool values)
    {
        var res = new List<object>();
        List<RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalPropertyInfo> list = null;
        try { list = t.PropertyList; } catch (Exception ex) { res.Add("<PropertyList error: " + (ex.InnerException ?? ex).Message + ">"); return res; }
        if (list == null) return res;
        foreach (var pi in list)
        {
            var d = new Dictionary<string, object>();
            d["name"] = pi.Name;
            if (pi.DesigntimeName != pi.Name) d["designName"] = pi.DesigntimeName;
            // Enums as "enum Name {A=0,B=4,...}": stored values are the numbers, which are NOT always 0..n-1.
            d["type"] = pi.PropertyType == null ? null : (pi.PropertyType.IsEnum
                ? "enum " + pi.PropertyType.Name + " {" + string.Join(",", Enum.GetValues(pi.PropertyType).Cast<object>().Select(x => x.ToString() + "=" + Convert.ToInt64(x))) + "}"
                : pi.PropertyType.Name);
            d["write"] = pi.CanWrite;
            if (!string.IsNullOrEmpty(pi.Description)) d["desc"] = pi.Description;
            if (values && pi.CanRead)
            {
                try { var v = t.GetProperty(pi.Name); d["value"] = v == null ? null : (v.GetType().IsPrimitive || v is string ? v : v.ToString()); }
                catch (Exception ex) { d["value"] = "<error: " + (ex.InnerException ?? ex).Message + ">"; }
            }
            res.Add(d);
        }
        return res;
    }

    static object SchemaNode(RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalTypeBase t, int depth, int max)
    {
        var d = new Dictionary<string, object>();
        d["class"] = t.GetType().Name;
        d["interfaces"] = GtInterfaces(t);
        d["props"] = PropList(t, true);
        if (depth < max)
        {
            var kids = new List<object>();
            try { foreach (var c in t.EnumChildren()) kids.Add(SchemaNode(c, depth + 1, max)); }
            catch (Exception ex) { kids.Add("<EnumChildren error: " + (ex.InnerException ?? ex).Message + ">"); }
            if (kids.Count > 0) d["children"] = kids;
        }
        return d;
    }

    // Read-only exploration of the writable HMI API. Never saves. With probeDevices=true it creates a
    // scratch screen in memory, creates one panel device of every EnumPanelDeviceType on it and reports
    // each device's property list (the scratch objects are discarded because nothing is saved).
    static object HmiSchema(RA.CCW.AutomationInterface.Types.ICcwSolution s, Dictionary<string, object> a)
    {
        var gt = Gt(s);
        int max = Convert.ToInt32(Str(a, "depth", "3"));
        var tree = new List<object>();
        RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalScreenManager screens = null;
        foreach (var c in gt.EnumChildren())
        {
            tree.Add(SchemaNode(c, 0, max));
            if (screens == null) screens = c as RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalScreenManager;
        }
        var res = new Dictionary<string, object> { { "projectClass", gt.GetType().FullName }, { "tree", tree } };
        var settings = FindGt<RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalSettingManager>(gt) as RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalTypeBase;
        if (settings != null)
        {
            try { res["appImages"] = StrList(settings.GetProperty("AppImageList")); res["systemImages"] = StrList(settings.GetProperty("SystemImageList")); } catch { }
        }
        if (Bool(a, "probeDevices", false))
        {
            var almMgr = FindGt<RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalAlarmManager>(gt);
            if (almMgr != null)
            {
                try
                {
                    var alm = (RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalTypeBase)almMgr.CreateAlarm();
                    var kids = new List<object>();
                    try { foreach (var c in alm.EnumChildren()) kids.Add(new Dictionary<string, object> { { "class", c.GetType().Name }, { "props", PropList(c, true) } }); } catch { }
                    res["alarm"] = new Dictionary<string, object> { { "class", alm.GetType().Name }, { "props", PropList(alm, true) }, { "children", kids } };
                }
                catch (Exception ex) { res["alarm"] = "<CreateAlarm error: " + string.Join(" | ", Program.Describe(ex)) + ">"; }
            }
            var mem = FindGt<RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalMemoryTagManager>(gt);
            if (mem != null)
            {
                try { res["memoryTag"] = PropList((RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalTypeBase)mem.CreateMemoryTag(), true); }
                catch (Exception ex) { res["memoryTag"] = "<error: " + ex.Message + ">"; }
            }
            if (screens == null) { res["devices"] = "no IGraphicTerminalScreenManager among the project's children"; return res; }
            var devices = new Dictionary<string, object>();
            RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalScreen scr = null;
            try { scr = screens.CreateScreen(); res["scratchScreen"] = new Dictionary<string, object> { { "class", scr.GetType().Name }, { "interfaces", GtInterfaces(scr) }, { "props", PropList((RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalTypeBase)scr, true) } }; }
            catch (Exception ex) { res["scratchScreen"] = "<CreateScreen error: " + string.Join(" | ", Program.Describe(ex)) + ">"; return res; }
            foreach (RA.CCW.AutomationInterface.GraphicTerminal.Types.EnumPanelDeviceType kind in Enum.GetValues(typeof(RA.CCW.AutomationInterface.GraphicTerminal.Types.EnumPanelDeviceType)))
            {
                try
                {
                    var dev = scr.CreatePanelDevice(kind);
                    var tb = (RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalTypeBase)dev;
                    var kids = new List<object>();
                    try { foreach (var c in tb.EnumChildren()) kids.Add(new Dictionary<string, object> { { "class", c.GetType().Name }, { "interfaces", GtInterfaces(c) }, { "props", PropList(c, true) } }); } catch { }
                    devices[kind.ToString()] = new Dictionary<string, object> { { "class", dev.GetType().Name }, { "interfaces", GtInterfaces(dev) }, { "props", PropList(tb, true) }, { "children", kids } };
                }
                catch (Exception ex) { devices[kind.ToString()] = "<error: " + string.Join(" | ", Program.Describe(ex)) + ">"; }
            }
            res["devices"] = devices;
        }
        return res;
    }

    // Finds the first object implementing T among the project's children (two levels deep).
    static T FindGt<T>(RA.CCW.AutomationInterface.GraphicTerminal.Types.ICcwGraphicTerminalProject gt) where T : class
    {
        foreach (var c in gt.EnumChildren())
        {
            var hit = c as T;
            if (hit != null) return hit;
            foreach (var cc in c.EnumChildren())
            {
                hit = cc as T;
                if (hit != null) return hit;
            }
        }
        return null;
    }

    static object ConvertGt(Type t, object v)
    {
        if (v == null) return null;
        var u = Nullable.GetUnderlyingType(t) ?? t;
        if (u.IsEnum) return v is string ? Enum.Parse(u, (string)v, true) : Enum.ToObject(u, Convert.ToInt64(v));
        if (u == typeof(bool) && v is string) { var sv = ((string)v).Trim(); return sv == "1" || sv.Equals("true", StringComparison.OrdinalIgnoreCase); }
        // Tag "Data Type" is a plain Int32 holding a VARIANT code; accept the EnumTagDataType name (MvVT_BOOL = 11 ...).
        double dummy;
        if (u == typeof(int) && v is string && !double.TryParse((string)v, out dummy))
            return (int)Enum.Parse(typeof(RA.CCW.AutomationInterface.GraphicTerminal.Types.EnumTagDataType), (string)v, true);
        return Convert.ChangeType(v, u, System.Globalization.CultureInfo.InvariantCulture);
    }

    // Sets properties by display name ("Write Tag") or design-time name ("WriteTag"), case-insensitive.
    // Unknown names and refused values go to errors; the rest are applied.
    static void SetGtProps(RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalTypeBase t, Dictionary<string, object> props, string where, List<object> errors)
    {
        if (props == null) return;
        var list = t.PropertyList ?? new List<RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalPropertyInfo>();
        // CCW clamps an object into the screen when Left/Top is set, using the size it has AT THAT MOMENT
        // (default 100x100): set Width/Height first and Left/Top last, or Top 551 + height 44 becomes Top 500.
        Func<string, int> rank = k => k.Equals("Width", StringComparison.OrdinalIgnoreCase) || k.Equals("Height", StringComparison.OrdinalIgnoreCase) ? 0
            : k.Equals("Left", StringComparison.OrdinalIgnoreCase) || k.Equals("Top", StringComparison.OrdinalIgnoreCase) ? 2 : 1;
        foreach (var kv in props.OrderBy(p => rank(p.Key)).ToList())
        {
            var pi = list.FirstOrDefault(p => string.Equals(p.Name, kv.Key, StringComparison.OrdinalIgnoreCase))
                  ?? list.FirstOrDefault(p => string.Equals(p.DesigntimeName, kv.Key, StringComparison.OrdinalIgnoreCase));
            if (pi == null) { errors.Add(where + ": unknown property '" + kv.Key + "' (available: " + string.Join(", ", list.Select(p => p.Name)) + ")"); continue; }
            if (!pi.CanWrite) { errors.Add(where + ": property '" + pi.Name + "' is read-only"); continue; }
            try
            {
                var v = ConvertGt(pi.PropertyType, kv.Value);
                if (!t.SetProperty(pi.Name, v)) { errors.Add(where + ": SetProperty('" + pi.Name + "', " + Convert.ToString(kv.Value) + ") returned false"); continue; }
                // CCW may clamp/snap a value (e.g. moves an object to fit the screen): report what it kept.
                if (Adjusted != null && pi.CanRead)
                {
                    object back = null;
                    try { back = t.GetProperty(pi.Name); } catch { }
                    string want = Convert.ToString(v is Enum ? Convert.ToInt64(v) : v, System.Globalization.CultureInfo.InvariantCulture);
                    string got = Convert.ToString(back is Enum ? Convert.ToInt64(back) : back, System.Globalization.CultureInfo.InvariantCulture);
                    if (back != null && want != got && !(v is bool) && !string.Equals(want, got, StringComparison.OrdinalIgnoreCase))
                        Adjusted.Add(where + ": " + pi.Name + " " + want + " -> " + got);
                }
            }
            catch (Exception ex) { errors.Add(where + ": " + pi.Name + " = " + Convert.ToString(kv.Value) + " -> " + string.Join(" | ", Program.Describe(ex))); }
        }
    }

    /// Deletes every panel device on a screen. DeletePanelDevice is found by reflection (its parameter type is not
    /// used anywhere else in the bridge). Returns the number removed, or -1 when the screen could not be emptied.
    static int ClearScreen(RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalScreen scr, string where, List<object> errors)
    {
        var tb = (RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalTypeBase)scr;
        var types = new List<Type> { scr.GetType() };
        types.AddRange(scr.GetType().GetInterfaces());
        System.Reflection.MethodInfo del = null;
        foreach (var t in types)
        {
            del = t.GetMethods().FirstOrDefault(m => m.Name == "DeletePanelDevice" && m.GetParameters().Length == 1);
            if (del != null) break;
        }
        if (del == null) { errors.Add(where + ": screen has no DeletePanelDevice"); return -1; }
        int removed = 0;
        foreach (var kid in tb.EnumChildren().ToList())
        {
            try
            {
                if (!del.GetParameters()[0].ParameterType.IsInstanceOfType(kid)) { errors.Add(where + ": child is not a panel device (" + kid.GetType().Name + ")"); return -1; }
                var ok = del.Invoke(scr, new object[] { kid });
                if (ok is bool && !(bool)ok) { errors.Add(where + ": DeletePanelDevice refused " + Convert.ToString(kid.GetProperty("Name"))); return -1; }
                removed++;
            }
            catch (Exception ex) { errors.Add(where + ": DeletePanelDevice -> " + string.Join(" | ", Program.Describe(ex))); return -1; }
        }
        if (tb.EnumChildren().Any()) { errors.Add(where + ": " + tb.EnumChildren().Count() + " objects left after clearing"); return -1; }
        return removed;
    }

    static RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalTypeBase FindByName(IEnumerable<RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalTypeBase> items, string prop, string name)
    {
        if (string.IsNullOrEmpty(name) || items == null) return null;
        foreach (var it in items)
        {
            try { if (string.Equals(Convert.ToString(it.GetProperty(prop)), name, StringComparison.OrdinalIgnoreCase)) return it; } catch { }
        }
        return null;
    }

    static List<string> StrList(object v)
    {
        var e = v as IEnumerable;
        return e == null || v is string ? new List<string>() : e.Cast<object>().Select(x => Convert.ToString(x)).ToList();
    }

    // Writes HMI content into the (staged, throwaway) PanelView project and saves it.
    // args: { externalTags:[{props}], memoryTags:[{props}], screens:[{replace, props:{Name,Screen Number,...},
    //         objects:[{type:EnumPanelDeviceType, props:{...}, states:[{props}]}]}], dryRun }
    static List<object> Adjusted;

    static object HmiApply(RA.CCW.AutomationInterface.Types.ICcwSolution s, Dictionary<string, object> a)
    {
        var gt = Gt(s);
        Adjusted = new List<object>();
        var errors = new List<object>();
        var done = new List<object>();
        var res = new Dictionary<string, object>();

        var ext = FindGt<RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalExternalTagManager>(gt);
        var mem = FindGt<RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalMemoryTagManager>(gt);
        var scrMgr = FindGt<RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalScreenManager>(gt);
        var settings = FindGt<RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalSettingManager>(gt) as RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalTypeBase;
        if (settings != null)
        {
            try { res["appImages"] = StrList(settings.GetProperty("AppImageList")); res["systemImages"] = StrList(settings.GetProperty("SystemImageList")); } catch { }
        }

        // Deletions first, so a deleted name can be re-created in the same call.
        foreach (var o in List(a, "deleteTags"))
        {
            var name = Convert.ToString(o);
            var hit = FindByName(((RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalTypeBase)ext).EnumChildren(), "Tag Name", name);
            if (hit != null && ext.DeleteExternalTag((RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalExternalTag)hit)) { done.Add("deleted external tag " + name); continue; }
            hit = FindByName(((RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalTypeBase)mem).EnumChildren(), "Tag Name", name);
            if (hit != null && mem.DeleteMemoryTag((RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalMemoryTag)hit)) { done.Add("deleted memory tag " + name); continue; }
            errors.Add("deleteTags: no external/memory tag named " + name);
        }
        foreach (var o in List(a, "deleteScreens"))
        {
            var name = Convert.ToString(o);
            var hit = FindByName(((RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalTypeBase)scrMgr).EnumChildren(), "Name", name) as RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalScreen;
            if (hit != null && scrMgr.DeleteScreen(hit)) done.Add("deleted screen " + name);
            else errors.Add("deleteScreens: no user screen named " + name);
        }

        // Alarms: replaceAlarms deletes every existing alarm first; each item is created and its props set.
        var almMgr = FindGt<RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalAlarmManager>(gt);
        if (Bool(a, "replaceAlarms", false) && almMgr != null)
        {
            int n = 0;
            foreach (var old in ((RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalTypeBase)almMgr).EnumChildren().ToList())
            {
                var oa = old as RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalAlarm;
                if (oa != null && almMgr.DeleteAlarm(oa)) n++;
            }
            done.Add("deleted " + n + " existing alarms");
        }
        int ai = 0;
        foreach (var o in List(a, "alarms"))
        {
            var d = (Dictionary<string, object>)o; var where = "alarms[" + (ai++) + "]";
            try
            {
                var alm = (RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalTypeBase)almMgr.CreateAlarm();
                if (!res.ContainsKey("alarmSchema")) res["alarmSchema"] = PropList(alm, true);
                SetGtProps(alm, Dict(d, "props"), where, errors);
                done.Add(where + " created alarm");
            }
            catch (Exception ex) { errors.Add(where + ": " + string.Join(" | ", Program.Describe(ex))); }
        }

        // Tags are upserted by "Tag Name": an existing tag is updated in place, otherwise one is created.
        int i = 0;
        foreach (var o in List(a, "externalTags"))
        {
            var d = (Dictionary<string, object>)o; var where = "externalTags[" + (i++) + "]";
            try
            {
                var props = Dict(d, "props");
                var tag = FindByName(((RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalTypeBase)ext).EnumChildren(), "Tag Name", Str(props, "Tag Name", null));
                bool created = tag == null;
                if (created) tag = (RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalTypeBase)ext.CreateExternalTag();
                if (!res.ContainsKey("externalTagSchema")) res["externalTagSchema"] = PropList(tag, true);
                SetGtProps(tag, props, where, errors);
                done.Add(where + (created ? " created " : " updated ") + Convert.ToString(tag.GetProperty("Tag Name")));
            }
            catch (Exception ex) { errors.Add(where + ": " + string.Join(" | ", Program.Describe(ex))); }
        }
        i = 0;
        foreach (var o in List(a, "memoryTags"))
        {
            var d = (Dictionary<string, object>)o; var where = "memoryTags[" + (i++) + "]";
            try
            {
                var props = Dict(d, "props");
                var tag = FindByName(((RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalTypeBase)mem).EnumChildren(), "Tag Name", Str(props, "Tag Name", null));
                bool created = tag == null;
                if (created) tag = (RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalTypeBase)mem.CreateMemoryTag();
                if (!res.ContainsKey("memoryTagSchema")) res["memoryTagSchema"] = PropList(tag, true);
                SetGtProps(tag, props, where, errors);
                done.Add(where + (created ? " created " : " updated ") + Convert.ToString(tag.GetProperty("Tag Name")));
            }
            catch (Exception ex) { errors.Add(where + ": " + string.Join(" | ", Program.Describe(ex))); }
        }

        int si = 0;
        foreach (var o in List(a, "screens"))
        {
            var sd = (Dictionary<string, object>)o; var where = "screens[" + (si++) + "]";
            try
            {
                var sprops = Dict(sd, "props") ?? new Dictionary<string, object>();
                var name = Str(sprops, "Name", null);
                // replace: reuse the existing screen and clear its objects in place. Deleting a screen that has
                // objects and creating a new one breaks the new one: it takes over the freed Screen Number and
                // every CreatePanelDevice on it throws NullReferenceException (gotcha 39).
                RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalScreen scr = null;
                bool clearFailed = false;
                if (name != null && Bool(sd, "replace", false))
                {
                    foreach (var old in ((RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalTypeBase)scrMgr).EnumChildren().ToList())
                    {
                        var os = old as RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalScreen;
                        if (os == null || !string.Equals(Convert.ToString(old.GetProperty("Name")), name, StringComparison.OrdinalIgnoreCase)) continue;
                        if (scr != null) { scrMgr.DeleteScreen(os); done.Add(where + " deleted duplicate screen " + name); continue; }
                        int removed = ClearScreen(os, where, errors);
                        if (removed < 0) { errors.Add(where + ": could not clear screen " + name + " - nothing written to it"); clearFailed = true; break; }
                        scr = os;
                        done.Add(where + " cleared screen " + name + " (" + removed + " objects removed)");
                    }
                    if (clearFailed) continue;
                }
                if (scr == null) scr = scrMgr.CreateScreen();
                var stb = (RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalTypeBase)scr;
                SetGtProps(stb, sprops, where, errors);
                int oi = 0, made = 0;
                foreach (var oo in List(sd, "objects"))
                {
                    var od = (Dictionary<string, object>)oo; var ow = where + ".objects[" + (oi++) + "]";
                    try
                    {
                        var kind = (RA.CCW.AutomationInterface.GraphicTerminal.Types.EnumPanelDeviceType)Enum.Parse(typeof(RA.CCW.AutomationInterface.GraphicTerminal.Types.EnumPanelDeviceType), Req(od, "type"), true);
                        var pd = scr.CreatePanelDevice(kind);
                        var dev = (RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalTypeBase)pd;
                        SetGtProps(dev, Dict(od, "props"), ow, errors);
                        // stateCount: grow/shrink the state list (multistate buttons/indicators). The LAST state is
                        // the error state on CCW devices, so states are added/removed just before it.
                        // CreateState APPENDS after the error state (CCW only moves the error state back to the
                        // end on save/reload), so remember which child is the error state before growing and
                        // apply the caller's states with that one last. Otherwise state N+1 lands on the error
                        // state and the trailing "error" props land on a value state (validation error 4053
                        // "does not have unique state values", seen 2026-11-30).
                        RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalTypeBase errorState = null;
                        int errorIdx = -1;
                        object scObj;
                        if (od.TryGetValue("stateCount", out scObj) && scObj != null)
                        {
                            int want = Convert.ToInt32(scObj);
                            try
                            {
                                int guard = 0;
                                while (dev.EnumChildren().Count() > want && guard++ < 64)
                                {
                                    var kids = dev.EnumChildren().ToList();
                                    var victim = kids.Count >= 2 ? kids[kids.Count - 2] : kids[kids.Count - 1];
                                    if (!pd.DeleteState(victim)) { errors.Add(ow + ": DeleteState refused"); break; }
                                }
                                var before = dev.EnumChildren().ToList();
                                if (before.Count > 0 && before.Count < want) { errorState = before[before.Count - 1]; errorIdx = before.Count - 1; }
                                guard = 0;
                                while (dev.EnumChildren().Count() < want && guard++ < 64)
                                {
                                    if (pd.CreateState() == null) { errors.Add(ow + ": CreateState returned null"); break; }
                                }
                            }
                            catch (Exception ex) { errors.Add(ow + ": stateCount " + want + " -> " + string.Join(" | ", Program.Describe(ex))); }
                        }
                        var states = dev.EnumChildren().ToList();
                        if (errorState != null)
                        {
                            // Same wrapper object if the AI caches them; otherwise by position (new states are appended).
                            if (states.Remove(errorState)) states.Add(errorState);
                            else if (errorIdx >= 0 && errorIdx < states.Count - 1) { var e = states[errorIdx]; states.RemoveAt(errorIdx); states.Add(e); }
                        }
                        int k = 0;
                        foreach (var st in List(od, "states"))
                        {
                            if (k >= states.Count) { errors.Add(ow + ": " + kind + " has only " + states.Count + " states"); break; }
                            SetGtProps(states[k], Dict((Dictionary<string, object>)st, "props"), ow + ".states[" + k + "]", errors);
                            k++;
                        }
                        made++;
                    }
                    catch (Exception ex) { errors.Add(ow + ": " + string.Join(" | ", Program.Describe(ex))); }
                }
                done.Add(where + " wrote screen " + Convert.ToString(stb.GetProperty("Name")) + " #" + Convert.ToString(stb.GetProperty("Screen Number")) + " with " + made + " objects");
            }
            catch (Exception ex) { errors.Add(where + ": " + string.Join(" | ", Program.Describe(ex))); }
        }

        res["done"] = done;
        res["errors"] = errors;
        res["adjusted"] = Adjusted;
        if (Bool(a, "dryRun", false)) { res["saved"] = false; return res; }
        // abortOnErrors (the screen editor): any error -> save nothing, so a half-written screen never reaches the project.
        if (Bool(a, "abortOnErrors", false) && errors.Count > 0) { res["saved"] = false; res["aborted"] = true; return res; }
        // Safe only because bridge.mjs hands us a throwaway HMI copy whose Library.pvc points at itself (gotcha 0).
        var save = gt.GetType().GetMethod("Save", Type.EmptyTypes);
        if (save == null) throw new InvalidOperationException("graphic terminal project has no Save()");
        save.Invoke(gt, null);
        res["saved"] = true;
        res["chaFile"] = gt.ChaFilePath;
        return res;
    }

    static object DumpData(RA.CCW.AutomationInterface.GraphicTerminal.Types.IGraphicTerminalDataBase d, int depth, int max)
    {
        if (d == null) return null;
        var res = new Dictionary<string, object>();
        res["key"] = d.KeyPropertyName;
        res["props"] = d.Properties;
        if (d.Children != null && d.Children.Count > 0)
        {
            if (depth >= max) res["children"] = d.Children.Count + " (truncated)";
            else res["children"] = d.Children.Select(c => DumpData(c, depth + 1, max)).ToList();
        }
        return res;
    }
}

// ---------------------------------------------------------------------------------------------------------
// Build without anyone clicking. The Automation Interface has no Build(), but CCW.Shell is a Visual Studio
// isolated shell: it registers its DTE in the Running Object Table as "!CCW.DTE.1.0:<pid>", and
// DTE.Solution.SolutionBuild.BuildProject(config, project, true) runs CCW's real Micro800 compiler
// synchronously (same as the toolbar's Build). The compiler messages go to CCW's own Output window, which
// DTE does not expose (OutputWindowPanes and ErrorList.ErrorItems stay empty), so they are read with UI
// Automation: Output = WPF text view inside tool window ST:0:0:{34e76e81-...}, Error List rows = DataItems
// inside ST:0:0:{d78612c7-...}. The PanelView project is not part of the VS build (BuildProject on it does
// nothing) and its Device.Build needs a device selected in a custom-drawn tree - not covered.
// Either attaches to a CCW that already has `sln` open, or starts CCW minimized on `sln`, builds, and quits
// without saving. Node passes a throwaway controller-only copy for the latter (bridge.mjs ccwBuild).
static class GuiBuild
{
    const string OutputPane = "ST:0:0:{34e76e81-ee4a-11d0-ae2e-00a0c90fffc3}";
    const string ErrorPane = "ST:0:0:{d78612c7-9962-4b83-95d9-268046dad23a}";
    const string DtePrefix = "!CCW.DTE."; // "!CCW.DTE.1.0:<pid>" on CCW 22

    [System.Runtime.InteropServices.DllImport("ole32.dll")]
    static extern int GetRunningObjectTable(int reserved, out System.Runtime.InteropServices.ComTypes.IRunningObjectTable rot);
    [System.Runtime.InteropServices.DllImport("ole32.dll")]
    static extern int CreateBindCtx(int reserved, out System.Runtime.InteropServices.ComTypes.IBindCtx ctx);

    /// <summary>pid -> DTE object for every running CCW shell.</summary>
    static Dictionary<int, object> RunningDtes()
    {
        var res = new Dictionary<int, object>();
        System.Runtime.InteropServices.ComTypes.IRunningObjectTable rot;
        if (GetRunningObjectTable(0, out rot) != 0) return res;
        System.Runtime.InteropServices.ComTypes.IEnumMoniker en;
        rot.EnumRunning(out en);
        var m = new System.Runtime.InteropServices.ComTypes.IMoniker[1];
        System.Runtime.InteropServices.ComTypes.IBindCtx ctx;
        CreateBindCtx(0, out ctx);
        while (en.Next(1, m, IntPtr.Zero) == 0)
        {
            string name;
            try { m[0].GetDisplayName(ctx, null, out name); } catch { continue; }
            if (name == null || !name.StartsWith(DtePrefix)) continue;
            int pid;
            if (!int.TryParse(name.Substring(name.LastIndexOf(':') + 1), out pid)) continue;
            object o;
            if (rot.GetObject(m[0], out o) == 0 && o != null) res[pid] = o;
        }
        return res;
    }

    static string Norm(string p)
    {
        try { return Path.GetFullPath(p).TrimEnd('\\').ToLowerInvariant(); } catch { return (p ?? "").ToLowerInvariant(); }
    }

    static string SolutionOf(object dte)
    {
        try { dynamic d = dte; return (string)d.Solution.FullName; } catch { return null; }
    }

    static bool ArgBool(Dictionary<string, object> a, string k, bool def)
    {
        object v;
        return a.TryGetValue(k, out v) && v != null ? Convert.ToBoolean(v) : def;
    }

    static int ArgInt(Dictionary<string, object> a, string k, int def)
    {
        object v;
        return a.TryGetValue(k, out v) && v != null ? Convert.ToInt32(v) : def;
    }

    static string ArgStr(Dictionary<string, object> a, string k)
    {
        object v;
        return a.TryGetValue(k, out v) && v != null ? Convert.ToString(v) : null;
    }

    public static object Run(string sln, Dictionary<string, object> a)
    {
        if (sln == null) throw new ArgumentException("solution path required");
        var ccwDir = Environment.GetEnvironmentVariable("CCW_INSTALL_DIR") ?? @"C:\Program Files (x86)\Rockwell Automation\CCW";
        int startTimeout = ArgInt(a, "startTimeoutSec", 240);
        bool keepOpen = ArgBool(a, "keepOpen", false);
        string projectFile = ArgStr(a, "projectFile");
        var clock = System.Diagnostics.Stopwatch.StartNew();
        MessageFilter.Register();
        try
        {
            object dteObj = null;
            int pid = 0;
            bool attached = false;
            foreach (var kv in RunningDtes())
            {
                var s = SolutionOf(kv.Value);
                if (s != null && Norm(s) == Norm(sln)) { dteObj = kv.Value; pid = kv.Key; attached = true; break; }
            }
            System.Diagnostics.Process proc = null;
            if (dteObj == null)
            {
                if (ArgBool(a, "attachOnly", false)) throw new InvalidOperationException("No running CCW has " + sln + " open.");
                var exe = Path.Combine(ccwDir, "CCW.Shell.exe");
                if (!File.Exists(exe)) throw new FileNotFoundException("CCW not found", exe);
                var psi = new System.Diagnostics.ProcessStartInfo(exe, "\"" + sln + "\"");
                psi.UseShellExecute = true;
                psi.WindowStyle = ArgBool(a, "visible", false) ? System.Diagnostics.ProcessWindowStyle.Normal : System.Diagnostics.ProcessWindowStyle.Minimized;
                proc = System.Diagnostics.Process.Start(psi);
                pid = proc.Id;
                Program.T("launched CCW pid " + pid);
                var deadline = DateTime.UtcNow.AddSeconds(startTimeout);
                while (DateTime.UtcNow < deadline)
                {
                    if (proc.HasExited) throw new InvalidOperationException("CCW exited during startup (code " + proc.ExitCode + ")");
                    object o;
                    if (RunningDtes().TryGetValue(pid, out o))
                    {
                        var s = SolutionOf(o);
                        if (s != null && Norm(s) == Norm(sln)) { dteObj = o; break; }
                    }
                    System.Threading.Thread.Sleep(1000);
                }
                if (dteObj == null)
                {
                    var titles = WindowTitles(pid);
                    KillQuietly(proc);
                    throw new TimeoutException("CCW did not open the solution within " + startTimeout + " s. Its windows: " + string.Join(" | ", titles));
                }
            }
            long openedMs = clock.ElapsedMilliseconds;
            dynamic dte = dteObj;
            try
            {
                string project = FindProject(dte, sln, projectFile);
                // A just-opened solution may still be loading its devices: BuildProject then builds nothing.
                string output = null;
                int failed = -1;
                long buildMs = 0;
                string config = null;
                for (int attempt = 0; attempt < 6; attempt++)
                {
                    if (attempt > 0 || !attached) System.Threading.Thread.Sleep(attempt == 0 ? 3000 : 5000);
                    TryCommand(dte, "View.Output");
                    TryCommand(dte, "Edit.ClearOutputWindow");
                    dynamic sb = dte.Solution.SolutionBuild;
                    config = (string)sb.ActiveConfiguration.Name;
                    long t0 = clock.ElapsedMilliseconds;
                    sb.BuildProject(config, project, true);
                    buildMs = clock.ElapsedMilliseconds - t0;
                    failed = Convert.ToInt32(sb.LastBuildInfo);
                    output = ReadOutput(pid, 20);
                    if (output != null && output.IndexOf("Build started", StringComparison.OrdinalIgnoreCase) >= 0) break;
                    Program.T("build attempt " + attempt + " produced no build output");
                }
                TryCommand(dte, "View.ErrorList");
                var rows = ReadErrorList(pid);
                return new Dictionary<string, object> {
                    { "attached", attached }, { "pid", pid }, { "solution", sln }, { "project", project }, { "configuration", config },
                    { "failedProjects", failed }, { "output", output ?? "" }, { "errorList", rows },
                    { "openMs", openedMs }, { "buildMs", buildMs },
                };
            }
            finally
            {
                if (!attached && !keepOpen)
                {
                    try { dte.Solution.Close(false); } catch (Exception e) { Program.T("close: " + e.Message); }
                    try { dte.Quit(); } catch (Exception e) { Program.T("quit: " + e.Message); }
                    if (proc != null && !proc.WaitForExit(30000)) KillQuietly(proc);
                    try
                    {
                        var lk = Path.Combine(Path.GetDirectoryName(sln), "UserAccess.CCW.tmp");
                        if (File.Exists(lk)) File.Delete(lk);
                    }
                    catch { }
                }
            }
        }
        finally { MessageFilter.Revoke(); }
    }

    static void KillQuietly(System.Diagnostics.Process p)
    {
        try { if (!p.HasExited) p.Kill(); } catch { }
    }

    static void TryCommand(dynamic dte, string name)
    {
        try { dte.ExecuteCommand(name, ""); } catch (Exception e) { Program.T(name + ": " + e.Message); }
    }

    /// <summary>UniqueName of the controller project: the one whose file is projectFile, else the first .acfproj pointing at an .accdb.</summary>
    static string FindProject(dynamic dte, string sln, string projectFile)
    {
        var dir = Path.GetDirectoryName(sln);
        string fallback = null;
        var seen = new List<string>();
        foreach (dynamic p in dte.Solution.Projects)
        {
            string unique;
            try { unique = (string)p.UniqueName; } catch { continue; }
            seen.Add(unique);
            var full = Path.Combine(dir, unique);
            if (projectFile != null && Norm(full) == Norm(projectFile)) return unique;
            if (fallback == null && File.Exists(full) && File.ReadAllText(full).IndexOf(".accdb", StringComparison.OrdinalIgnoreCase) >= 0) fallback = unique;
        }
        if (fallback != null) return fallback;
        throw new InvalidOperationException("No Micro800 controller project in the open solution (projects: " + string.Join(", ", seen) + ")");
    }

    static System.Windows.Automation.AutomationElement MainWindow(int pid)
    {
        var cond = new System.Windows.Automation.PropertyCondition(System.Windows.Automation.AutomationElement.ProcessIdProperty, pid);
        foreach (System.Windows.Automation.AutomationElement w in System.Windows.Automation.AutomationElement.RootElement.FindAll(System.Windows.Automation.TreeScope.Children, cond))
        {
            if (w.Current.AutomationId == "VisualStudioMainWindow") return w;
        }
        return System.Windows.Automation.AutomationElement.RootElement.FindFirst(System.Windows.Automation.TreeScope.Children, cond);
    }

    static List<string> WindowTitles(int pid)
    {
        var res = new List<string>();
        try
        {
            var cond = new System.Windows.Automation.PropertyCondition(System.Windows.Automation.AutomationElement.ProcessIdProperty, pid);
            foreach (System.Windows.Automation.AutomationElement w in System.Windows.Automation.AutomationElement.RootElement.FindAll(System.Windows.Automation.TreeScope.Children, cond))
                res.Add(w.Current.Name);
        }
        catch { }
        return res;
    }

    static System.Windows.Automation.AutomationElement ById(System.Windows.Automation.AutomationElement root, string id)
    {
        if (root == null) return null;
        return root.FindFirst(System.Windows.Automation.TreeScope.Descendants,
            new System.Windows.Automation.PropertyCondition(System.Windows.Automation.AutomationElement.AutomationIdProperty, id));
    }

    /// <summary>Full text of CCW's Output window (retries while the tool window is being created).</summary>
    static string ReadOutput(int pid, int tries)
    {
        for (int i = 0; i < tries; i++)
        {
            try
            {
                var pane = ById(MainWindow(pid), OutputPane);
                var view = ById(pane, "WpfTextView");
                if (view != null)
                {
                    var tp = (System.Windows.Automation.TextPattern)view.GetCurrentPattern(System.Windows.Automation.TextPattern.Pattern);
                    return tp.DocumentRange.GetText(-1);
                }
            }
            catch (Exception e) { Program.T("read output: " + e.Message); }
            System.Threading.Thread.Sleep(500);
        }
        return null;
    }

    /// <summary>Error List rows: the row's accessible name ("Severity: Error. Description: ... Line: 0") and its cell texts.</summary>
    static List<object> ReadErrorList(int pid)
    {
        var rows = new List<object>();
        try
        {
            var pane = ById(MainWindow(pid), ErrorPane);
            if (pane == null) return rows;
            var items = pane.FindAll(System.Windows.Automation.TreeScope.Descendants,
                new System.Windows.Automation.PropertyCondition(System.Windows.Automation.AutomationElement.ControlTypeProperty, System.Windows.Automation.ControlType.DataItem));
            var cellCond = new System.Windows.Automation.PropertyCondition(System.Windows.Automation.AutomationElement.ControlTypeProperty, System.Windows.Automation.ControlType.Text);
            foreach (System.Windows.Automation.AutomationElement it in items)
            {
                var cells = new List<string>();
                foreach (System.Windows.Automation.AutomationElement t in it.FindAll(System.Windows.Automation.TreeScope.Descendants, cellCond))
                    cells.Add(t.Current.Name);
                rows.Add(new Dictionary<string, object> { { "name", it.Current.Name }, { "cells", cells } });
            }
        }
        catch (Exception e) { Program.T("read error list: " + e.Message); }
        return rows;
    }
}

// COM calls into a busy CCW are rejected with RPC_E_CALL_REJECTED ("Application is busy"); this message
// filter retries them (the standard Visual Studio automation pattern). Needs an STA thread (Main is [STAThread]).
[System.Runtime.InteropServices.ComImport, System.Runtime.InteropServices.Guid("00000016-0000-0000-C000-000000000046"),
 System.Runtime.InteropServices.InterfaceType(System.Runtime.InteropServices.ComInterfaceType.InterfaceIsIUnknown)]
interface IOleMessageFilter
{
    [System.Runtime.InteropServices.PreserveSig] int HandleInComingCall(int dwCallType, IntPtr hTaskCaller, int dwTickCount, IntPtr lpInterfaceInfo);
    [System.Runtime.InteropServices.PreserveSig] int RetryRejectedCall(IntPtr hTaskCallee, int dwTickCount, int dwRejectType);
    [System.Runtime.InteropServices.PreserveSig] int MessagePending(IntPtr hTaskCallee, int dwTickCount, int dwPendingType);
}

class MessageFilter : IOleMessageFilter
{
    [System.Runtime.InteropServices.DllImport("ole32.dll")]
    static extern int CoRegisterMessageFilter(IOleMessageFilter newFilter, out IOleMessageFilter oldFilter);
    public static void Register() { IOleMessageFilter old; CoRegisterMessageFilter(new MessageFilter(), out old); }
    public static void Revoke() { IOleMessageFilter old; CoRegisterMessageFilter(null, out old); }
    int IOleMessageFilter.HandleInComingCall(int dwCallType, IntPtr hTaskCaller, int dwTickCount, IntPtr lpInterfaceInfo) { return 0; }
    // SERVERCALL_RETRYLATER (2): retry after 200 ms, give up after 10 minutes.
    int IOleMessageFilter.RetryRejectedCall(IntPtr hTaskCallee, int dwTickCount, int dwRejectType) { return dwRejectType == 2 && dwTickCount < 600000 ? 200 : -1; }
    int IOleMessageFilter.MessagePending(IntPtr hTaskCallee, int dwTickCount, int dwPendingType) { return 2; }
}
