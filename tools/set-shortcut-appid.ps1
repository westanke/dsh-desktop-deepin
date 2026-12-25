<#
.SYNOPSIS
  Set System.AppUserModel.ID on .lnk shortcuts created by installer.nsi (issue IL5VP5).
.DESCRIPTION
  Windows taskbar groups windows by AppUserModelID. Electron sets the process ID via
  app.setAppUserModelId('dsh-deepin-shell'); shortcuts must carry the same ID so the
  taskbar button uses the shortcut's app.ico instead of the generic Electron/WScript icon.
#>
param(
  [Parameter(Mandatory = $true)] [string] $AppId,
  [Parameter(Mandatory = $true)] [string[]] $Shortcut
)

$ErrorActionPreference = 'Stop'

if (-not ([System.Management.Automation.PSTypeName]'DshShortcutAppId.Native').Type) {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

namespace DshShortcutAppId {
  [StructLayout(LayoutKind.Sequential)]
  public struct PropKey {
    public Guid fmtid;
    public uint pid;
  }

  // PROPVARIANT: vt + 3 reserved WORDs, union starts at offset 8 on x86 and x64.
  [StructLayout(LayoutKind.Sequential)]
  public struct PropVariant {
    public ushort vt;
    public ushort r1;
    public ushort r2;
    public ushort r3;
    public IntPtr pwszVal;
    public long pad1;
    public long pad2;
  }

  [ComImport, Guid("886D8EEB-8CF2-444A-8939-06C6C9D3A9CD"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IPropertyStore {
    void GetCount(out uint cProps);
    void GetAt(uint iProp, out PropKey pkey);
    void GetValue(ref PropKey key, out PropVariant pv);
    void SetValue(ref PropKey key, ref PropVariant pv);
    void Commit();
  }

  public static class Native {
    // GPS_READWRITE = 0x00000002
    [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
    public static extern void SHGetPropertyStoreFromParsingName(
      string pszPath, IntPtr pbc, uint flags,
      [In] ref Guid riid, [MarshalAs(UnmanagedType.Interface)] out IPropertyStore ppv);

    public static void SetAppUserModelId(string lnkPath, string appId) {
      var iid = new Guid("886D8EEB-8CF2-444A-8939-06C6C9D3A9CD");
      IPropertyStore store;
      SHGetPropertyStoreFromParsingName(lnkPath, IntPtr.Zero, 2, ref iid, out store);
      var key = new PropKey { fmtid = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), pid = 5 };
      var val = new PropVariant { vt = 31 /* VT_LPWSTR */, pwszVal = Marshal.StringToCoTaskMemUni(appId) };
      try {
        store.SetValue(ref key, ref val);
        store.Commit();
      } finally {
        Marshal.FreeCoTaskMem(val.pwszVal);
      }
    }
  }
}
'@
}

foreach ($lnk in $Shortcut) {
  if (Test-Path -LiteralPath $lnk) {
    [DshShortcutAppId.Native]::SetAppUserModelId($lnk, $AppId)
    Write-Host "AppUserModelID set: $lnk -> $AppId"
  }
}
exit 0
