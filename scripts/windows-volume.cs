using System;
using System.Text;
using System.Runtime.InteropServices;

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

  public static int Main() {
    try {
      Console.Write(Read(Environment.GetEnvironmentVariable("PANDA_STAGE_EXPORT_VOLUME_PATH")));
      return 0;
    } catch { return 1; }
  }
}
