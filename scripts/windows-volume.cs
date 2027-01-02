using System;
using System.Collections.Generic;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

// Shared by the packaged probe, persistent native helper (--serve), and PowerShell fallback.
public static class PandaVolume {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct FindData {
    public uint attributes;
    public System.Runtime.InteropServices.ComTypes.FILETIME created, accessed, written;
    public uint sizeHigh, sizeLow, reserved0, reserved1;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string filename;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)] public string alternateFilename;
  }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr FindFirstFile(string file, out FindData data);
  [DllImport("kernel32.dll")]
  private static extern bool FindClose(IntPtr handle);

  // Directory enumeration metadata exposes recall-on-open as well as
  // offline/recall-on-data-access. It does not open the file for content.
  private static string ReadAttributes(string file) {
    if (String.IsNullOrEmpty(file) || Path.GetFileName(file).IndexOfAny(new[] { '*', '?' }) >= 0)
      throw new InvalidOperationException("Expected one file");
    FindData data;
    IntPtr handle = FindFirstFile(file, out data);
    // Missing/denied files are a normal unknown metadata result, not a
    // broken transport requiring a helper restart. Do not open the leaf.
    if (handle == new IntPtr(-1)) return UInt32.MaxValue.ToString(System.Globalization.CultureInfo.InvariantCulture);
    try {
      return data.attributes.ToString(System.Globalization.CultureInfo.InvariantCulture);
    } finally { FindClose(handle); }
  }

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

  [StructLayout(LayoutKind.Sequential)]
  private struct FileInfoByHandle {
    public uint attributes;
    public System.Runtime.InteropServices.ComTypes.FILETIME created, accessed, written;
    public uint volume, sizeHigh, sizeLow, links, indexHigh, indexLow;
  }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  private static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security,
    uint creation, uint flags, IntPtr template);
  [DllImport("kernel32.dll")]
  private static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInfoByHandle info);
  [DllImport("kernel32.dll")]
  private static extern bool SetFileInformationByHandle(SafeFileHandle file, int kind, ref byte disposition, uint size);
  private static string Number(uint high, uint low) {
    return (((ulong)high << 32) | low).ToString(System.Globalization.CultureInfo.InvariantCulture);
  }

  // Open the single losable snapshot with no sharing. Check and delete using
  // that same file handle, never a second lookup of a potentially swapped path.
  private static bool ReclaimPixels(string folder, string[] args) {
    if (args.Length != 6 || Path.GetFileName(folder) != "export-visual-intermediate" ||
        (File.GetAttributes(folder) & FileAttributes.ReparsePoint) != 0 || Read(folder) != "Fixed|NTFS") return false;
    const uint readDelete = 0x80010000, openExisting = 3, openReparsePoint = 0x00200000;
    using (var file = CreateFile(Path.Combine(folder, "visuals.bin"), readDelete, 0,
      IntPtr.Zero, openExisting, openReparsePoint, IntPtr.Zero)) {
      FileInfoByHandle info;
      if (file.IsInvalid || !GetFileInformationByHandle(file, out info) || info.links != 1 ||
          (info.attributes & (uint)(FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0 ||
          Number(0, info.volume) != args[1] || Number(info.indexHigh, info.indexLow) != args[2] ||
          Number(info.sizeHigh, info.sizeLow) != args[3] ||
          Number((uint)info.written.dwHighDateTime, (uint)info.written.dwLowDateTime) != args[4]) return false;
      using (var reader = new FileStream(file, FileAccess.Read)) {
        var header = new byte[40];
        if (reader.Read(header, 0, header.Length) != header.Length ||
            Encoding.ASCII.GetString(header, 0, 8) != "PSVF0001" ||
            BitConverter.ToString(header, 8).Replace("-", "").ToLowerInvariant() != args[5]) return false;
        byte remove = 1;
        return SetFileInformationByHandle(file, 4, ref remove, 1); // FileDispositionInfo
      }
    }
  }

  [DllImport("kernel32.dll")]
  private static extern bool DeviceIoControl(SafeFileHandle file, uint code, IntPtr input, uint inputSize,
    [Out] byte[] buffer, uint size, out uint returned, IntPtr overlapped);

  // A metadata tuple alone is insufficient after an in-place overwrite.
  // Use a local fixed NTFS file with a nonzero per-file change journal record.
  private static string ImageVersion(string file) {
    if (Read(Path.GetDirectoryName(file)) != "Fixed|NTFS") return "";
    const uint genericRead = 0x80000000, shareRead = 1, openExisting = 3, openReparsePoint = 0x00200000;
    using (var handle = CreateFile(file, genericRead, shareRead, IntPtr.Zero, openExisting, openReparsePoint, IntPtr.Zero)) {
      FileInfoByHandle info;
      if (handle.IsInvalid || !GetFileInformationByHandle(handle, out info) || info.links != 1 ||
          (info.attributes & 0x441410) != 0 || info.volume == 0 || (info.indexHigh | info.indexLow) == 0) return "";
      // FSCTL_READ_FILE_USN_DATA, USN_RECORD_V2 only. Fail closed on unknown layouts.
      var record = new byte[4096];
      uint count;
      if (!DeviceIoControl(handle, 0x000900eb, IntPtr.Zero, 0, record, (uint)record.Length, out count, IntPtr.Zero) ||
          count < 60 || BitConverter.ToUInt16(record, 4) != 2 || BitConverter.ToInt64(record, 24) <= 0) return "";
      return Number(0, info.volume) + ":" + Number(info.indexHigh, info.indexLow) + ":" +
        Number(info.sizeHigh, info.sizeLow) + ":" + Number((uint)info.created.dwHighDateTime, (uint)info.created.dwLowDateTime) +
        ":" + BitConverter.ToInt64(record, 24).ToString(System.Globalization.CultureInfo.InvariantCulture);
    }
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

  private static string ReadSubtitleRegistry() {
    const string root = @"SOFTWARE\Microsoft\Windows NT\CurrentVersion\";
    var rows = new List<string>();
    foreach (var group in new[] { "Fonts", "UserFonts", "FontSubstitutes", @"FontLink\SystemLink" }) {
      bool user = group == "UserFonts";
      var hive = user ? Registry.CurrentUser : Registry.LocalMachine;
      using (var key = hive.OpenSubKey(root + (user ? "Fonts" : group))) {
        if (key == null) throw new InvalidOperationException("Font key unavailable");
        var names = key.GetValueNames();
        Array.Sort(names, StringComparer.Ordinal);
        foreach (var name in names) {
          object value = key.GetValue(name, null, RegistryValueOptions.DoNotExpandEnvironmentNames);
          var strings = value as string[] ?? new[] { (string)value };
          var fields = new List<string> { group, name, key.GetValueKind(name).ToString() };
          fields.AddRange(strings);
          foreach (var field in fields)
            if (field == null || field.IndexOfAny(new[] { '\n', '\r', '\0' }) >= 0)
              throw new InvalidOperationException("Invalid font value");
          rows.Add(String.Join("\0", fields));
        }
      }
    }
    return String.Join("\n", rows);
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
        } else if (line.StartsWith("ATTR ", StringComparison.Ordinal)) {
          string file = Encoding.UTF8.GetString(Convert.FromBase64String(line.Substring(5)));
          Console.Out.WriteLine("OK " + ToB64(ReadAttributes(file)));
        } else if (line.StartsWith("IMGVER ", StringComparison.Ordinal)) {
          string file = Encoding.UTF8.GetString(Convert.FromBase64String(line.Substring(7)));
          Console.Out.WriteLine("OK " + ToB64(ImageVersion(file)));
        } else if (line == "FONT_REG") {
          Console.Out.WriteLine("OK " + ToB64(ReadSubtitleRegistry()));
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
      string folder = Environment.GetEnvironmentVariable("PANDA_STAGE_EXPORT_VOLUME_PATH");
      if (args.Length == 0) Console.Write(Read(folder));
      else if (args[0] == "--reclaim-pixels" && ReclaimPixels(folder, args)) Console.Write("removed");
      else return 1;
      return 0;
    } catch { return 1; }
  }
}
