<#
.SYNOPSIS
  Set System.AppUserModel.ID on .lnk shortcuts created by installer.nsi (issue IL5VP5).
.DESCRIPTION
  Windows taskbar groups windows by AppUserModelID. Electron sets the process ID via
  app.setAppUserModelId('dsh-deepin-shell'); shortcuts must carry the same ID so the
  taskbar button uses the shortcut's app.ico instead of the generic Electron/WScript icon.

  Some Windows builds (e.g. Windows 10 Enterprise LTSC 2019 / 17763) fail to expose
  IPropertyStore through SHGetPropertyStoreFromParsingName for .lnk files (E_NOINTERFACE),
  so the P/Invoke route falls back to editing the MS-SHLLINK PropertyStoreDataBlock
  (0xA0000009) / MS-PROPSTORE serialized storage directly.
#>
param(
  [Parameter(Mandatory = $true)] [string] $AppId,
  [Parameter(Mandatory = $true)] [string[]] $Shortcut
)

$ErrorActionPreference = 'Stop'

function Set-AppIdViaPropertyStore([string]$lnkPath, [string]$appId) {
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
  [DshShortcutAppId.Native]::SetAppUserModelId($lnkPath, $appId)
}

function New-PropertyStoreBlock([string]$appId) {
  # [MS-SHLLINK] 2.5.7 PropertyStoreDataBlock:
  #   BlockSize(4) + BlockSignature(4) = 0xA0000009 + [MS-PROPSTORE] 2.1 store
  # [MS-PROPSTORE] 2.1 store:
  #   StoreSize(4) + storage(s) + terminator(4, zeros)
  # [MS-PROPSTORE] 2.2 storage:
  #   StorageSize(4) + Version(4)=0x53505331 + FormatID(16)=PKEY_AppUserModelID fmtid
  #   + value(s) + terminator(4, zeros)
  # [MS-PROPSTORE] 2.3.2 integer-name value:
  #   ValueSize(4) + Id(4)=5 + Reserved(1)=0 + [MS-OLEPS] 2.15 TypedPropertyValue
  #   Type(2)=VT_LPWSTR(0x001F) + Padding(2)=0 + UnicodeString(UTF-16LE + NUL)
  $unicode = [byte[]][Text.Encoding]::Unicode.GetBytes($appId + [char]0)
  # TypedPropertyValue: Type(2)=VT_LPWSTR(0x001F) + Padding(2)=0 + UnicodeString
  # UnicodeString: CharCount(4) + UTF-16LE 字符（含结尾 NUL）
  $typed = New-Object byte[] ([int](8 + $unicode.Length))
  $typed[0] = 0x1F
  [Array]::Copy([BitConverter]::GetBytes([uint32]($unicode.Length / 2)), 0, $typed, 4, 4)
  [Array]::Copy($unicode, 0, $typed, 8, $unicode.Length)

  $valueSize = 9 + $typed.Length
  $value = New-Object byte[] $valueSize
  [Array]::Copy([BitConverter]::GetBytes([uint32]$valueSize), 0, $value, 0, 4)
  [Array]::Copy([BitConverter]::GetBytes([uint32]5), 0, $value, 4, 4)
  [Array]::Copy($typed, 0, $value, 9, $typed.Length)

  $formatId = [Guid]::Parse('9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3').ToByteArray()
  $storageSize = 20 + $value.Length + 4
  $storage = New-Object byte[] (4 + $storageSize)
  [Array]::Copy([BitConverter]::GetBytes([uint32]$storageSize), 0, $storage, 0, 4)
  [Array]::Copy([BitConverter]::GetBytes([uint32]0x53505331), 0, $storage, 4, 4)
  [Array]::Copy($formatId, 0, $storage, 8, 16)
  [Array]::Copy($value, 0, $storage, 24, $value.Length)

  $storeSize = $storage.Length + 4
  $store = New-Object byte[] (4 + $storeSize)
  [Array]::Copy([BitConverter]::GetBytes([uint32]$storeSize), 0, $store, 0, 4)
  [Array]::Copy($storage, 0, $store, 4, $storage.Length)
  # [MS-PROPSTORE] 2.1：Serialized Property Store 必须以 StorageSize=0 的 storage 结束。
  [Array]::Clear($store, 4 + $storage.Length, 4)

  $block = New-Object byte[] (8 + $store.Length)
  [Array]::Copy([BitConverter]::GetBytes([uint32]$block.Length), 0, $block, 0, 4)
  $block[4] = [byte]9; $block[5] = [byte]0; $block[6] = [byte]0; $block[7] = [byte]160
  [Array]::Copy($store, 0, $block, 8, $store.Length)
  return ,$block
}

function Set-AppIdViaBinary([string]$lnkPath, [string]$appId) {
  $bytes = [byte[]][IO.File]::ReadAllBytes($lnkPath)
  if ($null -eq $bytes -or $bytes.Length -lt 0x4C) { throw "无效的快捷方式：$lnkPath" }
  $block = New-PropertyStoreBlock $appId
  # [MS-SHLLINK] ExtraData 位于 header+IDList+LinkInfo+StringData 之后，必须从
  # 0x4C 解析完前面的变长结构；这里按 BlockSize+BlockSignature 自洽性从后往前找
  # 合法的 PropertyStoreDataBlock（0xA0000009），整体**原地替换**，避免重复追加块。
  $found = -1; $oldSize = 0
  for ($i = $bytes.Length - 8; $i -ge 0x4C; $i--) {
    if ($bytes[$i + 4] -ne 9 -or $bytes[$i + 5] -ne 0 -or $bytes[$i + 6] -ne 0 -or $bytes[$i + 7] -ne 160) { continue }
    $sz = [int][BitConverter]::ToUInt32($bytes, $i)
    if ($sz -lt 12 -or ($i + $sz) -gt $bytes.Length) { continue }
    # 块尾部必须是 TerminalBlock(4 字节 0) 或文件结尾，或是下一个合法块
    $tail = $i + $sz
    if ($tail -eq $bytes.Length) { $found = $i; $oldSize = $sz; break }
    if ($tail + 4 -le $bytes.Length -and $bytes[$tail] -eq 0 -and $bytes[$tail + 1] -eq 0 -and $bytes[$tail + 2] -eq 0 -and $bytes[$tail + 3] -eq 0) {
      $found = $i; $oldSize = $sz; break
    }
  }
  if ($found -ge 0 -and $oldSize -eq $block.Length) {
    [Array]::Copy($block, 0, $bytes, $found, $block.Length)
    [IO.File]::WriteAllBytes($lnkPath, $bytes)
    return
  }
  if ($found -ge 0) {
    $tailStart = $found + $oldSize
    $tailLen = $bytes.Length - $tailStart
    $out = New-Object byte[] ($found + $block.Length + $tailLen)
    [Array]::Copy($bytes, 0, $out, 0, $found)
    [Array]::Copy($block, 0, $out, $found, $block.Length)
    if ($tailLen -gt 0) { [Array]::Copy($bytes, $tailStart, $out, ($found + $block.Length), $tailLen) }
    [IO.File]::WriteAllBytes($lnkPath, $out)
    return
  }
  # 缺失 PropertyStoreDataBlock：附加到末尾并补 TerminalBlock
  $out = New-Object byte[] ($bytes.Length + $block.Length + 4)
  [Array]::Copy($bytes, 0, $out, 0, $bytes.Length)
  [Array]::Copy($block, 0, $out, $bytes.Length, $block.Length)
  [IO.File]::WriteAllBytes($lnkPath, $out)
}
foreach ($lnk in $Shortcut) {
  if (Test-Path -LiteralPath $lnk) {
    try {
      Set-AppIdViaPropertyStore $lnk $AppId
    } catch {
      Set-AppIdViaBinary $lnk $AppId
    }
    Write-Host "AppUserModelID set: $lnk -> $AppId"
  }
}
exit 0
