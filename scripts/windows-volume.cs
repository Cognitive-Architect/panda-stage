using System;
using System.Collections.Generic;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;

// Shared by the packaged probe, persistent native helper (--serve), and PowerShell fallback.
public static class PandaVolume {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  private static extern bool GetVolumePathName(string folder, StringBuilder root, uint size);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  private static extern uint GetDriveType(string root);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  private static extern bool GetVolumeInformation(string root, IntPtr name, uint length,
    IntPtr serial, IntPtr component, IntPtr flags, StringBuilder fs, uint size);

  public static string Read(string folder) {
    // Use the actual mount point, including volumes mounted below a drive root.
    var root = new StringBuilder(32768);
    if (String.IsNullOrEmpty(folder) || !GetVolumePathName(folder, root, (uint)root.Capacity))
      throw new InvalidOperationException("Missing volume");
    string mount = root.ToString();
    uint type = GetDriveType(mount);
    if (type <= 1) throw new InvalidOperationException("Unknown drive");
    if (type != 3) return "Other|Unknown"; // DRIVE_FIXED
    var fs = new StringBuilder(256);
    if (!GetVolumeInformation(mount, IntPtr.Zero, 0, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, fs, (uint)fs.Capacity)
        || fs.Length == 0) throw new InvalidOperationException("Unknown file system");
    return "Fixed|" + fs;
  }

  public static string ReadFonts() {
    var asm = Assembly.Load("System.Drawing, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a");
    var ifcType = asm.GetType("System.Drawing.Text.InstalledFontCollection", true);
    var ifc = Activator.CreateInstance(ifcType);
    try {
      var familiesProp = ifcType.GetProperty("Families");
      var families = (Array)familiesProp.GetValue(ifc, null);
      var names = new List<string>(families.Length * 2);
      MethodInfo getNameMethod = null;
      PropertyInfo nameProp = null;
      foreach (var family in families) {
        try {
          if (nameProp == null) {
            var ft = family.GetType();
            nameProp = ft.GetProperty("Name");
            getNameMethod = ft.GetMethod("GetName", new[] { typeof(int) });
          }
          var n0 = nameProp.GetValue(family, null) as string;
          if (!String.IsNullOrWhiteSpace(n0)) names.Add(n0);
          var n1033 = getNameMethod.Invoke(family, new object[] { 1033 }) as string;
          if (!String.IsNullOrWhiteSpace(n1033)) names.Add(n1033);
          var n2052 = getNameMethod.Invoke(family, new object[] { 2052 }) as string;
          if (!String.IsNullOrWhiteSpace(n2052)) names.Add(n2052);
        } finally {
          var disp = family as IDisposable;
          if (disp != null) disp.Dispose();
        }
      }
      return String.Join("\n", names);
    } finally {
      var disp = ifc as IDisposable;
      if (disp != null) disp.Dispose();
    }
  }

  private static string ToB64(string value) {
    return Convert.ToBase64String(Encoding.UTF8.GetBytes(value ?? ""));
  }

  private static int Serve() {
    Console.InputEncoding = Encoding.UTF8;
    Console.OutputEncoding = Encoding.UTF8;
    string line;
    while ((line = Console.In.ReadLine()) != null) {
      if (line == "QUIT") return 0;
      try {
        if (line.StartsWith("VOL ", StringComparison.Ordinal)) {
          string folder = Encoding.UTF8.GetString(Convert.FromBase64String(line.Substring(4)));
          Console.Out.WriteLine("OK " + ToB64(Read(folder)));
        } else if (line == "FONTS") {
          Console.Out.WriteLine("OK " + ToB64(ReadFonts()));
        } else if (line == "PING") {
          Console.Out.WriteLine("OK " + ToB64("PONG"));
        } else {
          Console.Out.WriteLine("ERR " + ToB64("Unknown command"));
        }
      } catch (Exception ex) {
        Console.Out.WriteLine("ERR " + ToB64(ex.Message));
      }
      Console.Out.Flush();
    }
    return 0;
  }

  public static int Main(string[] args) {
    if (args != null && args.Length == 1 && args[0] == "--serve") return Serve();
    try {
      Console.Write(Read(Environment.GetEnvironmentVariable("PANDA_STAGE_EXPORT_VOLUME_PATH")));
      return 0;
    } catch { return 1; }
  }
}
