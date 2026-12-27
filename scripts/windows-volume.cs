using System;
using System.IO;
using System.Text;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

// Shared by the packaged probe and the PowerShell fallback.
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

  public static int Main(string[] args) {
    try {
      string folder = Environment.GetEnvironmentVariable("PANDA_STAGE_EXPORT_VOLUME_PATH");
      if (args.Length == 0) Console.Write(Read(folder));
      else if (args[0] == "--reclaim-pixels" && ReclaimPixels(folder, args)) Console.Write("removed");
      else return 1;
      return 0;
    } catch { return 1; }
  }
}
