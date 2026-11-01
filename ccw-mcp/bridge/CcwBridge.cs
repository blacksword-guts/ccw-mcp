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
        return code;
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
        if (sln == null) throw new ArgumentException("solution path required");

        RA.CCW.AutomationInterface.Types.ICcwSolution solution =
            RA.CCW.AutomationInterface.AIFactory.Instance.OpenCcwSolution(sln, Bool(a, "strict", true));
        try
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
                case "export-pou": return ExportPou(solution, Req(a, "pou"), Req(a, "file"));
                case "import-pou": return ImportPouNative(solution, a);
                case "delete-pou": return DeletePou(solution, Req(a, "pou"));
                default: throw new ArgumentException("unknown command: " + cmd);
            }
        }
        finally
        {
            try { solution.Close(); } catch { }
        }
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

    // Creates many variables with one open/save of the solution (create-variable costs ~20 s per call).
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
        return new Dictionary<string, object> { { "ChaFilePath", gt.ChaFilePath }, { "Data", DumpData(gt.GetGraphicTerminalProjectData(), 0, maxDepth) } };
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
