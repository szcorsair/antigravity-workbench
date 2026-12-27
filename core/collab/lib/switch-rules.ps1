param([string]$Target, [string]$Staged, [string]$Old)
$ErrorActionPreference = 'Stop'
# NTFS transaction: both directory moves commit together, or neither does.
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

public static class CompanyRules {
    [DllImport("KtmW32.dll", SetLastError=true)]
    static extern SafeFileHandle CreateTransaction(IntPtr attributes, IntPtr guid, uint options,
        uint isolation, uint flags, uint timeout, IntPtr description);
    [DllImport("KtmW32.dll", SetLastError=true)]
    static extern bool CommitTransaction(SafeFileHandle transaction);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool MoveFileTransacted(string source, string destination, IntPtr progress,
        IntPtr data, uint flags, SafeFileHandle transaction);

    public static void Swap(string target, string staged, string old) {
        using (var tx = CreateTransaction(IntPtr.Zero, IntPtr.Zero, 0, 0, 0, 0, IntPtr.Zero)) {
            if (tx.IsInvalid ||
                !MoveFileTransacted(target, old, IntPtr.Zero, IntPtr.Zero, 0, tx) ||
                !MoveFileTransacted(staged, target, IntPtr.Zero, IntPtr.Zero, 0, tx) ||
                !CommitTransaction(tx))
                throw new Win32Exception(Marshal.GetLastWin32Error());
        }
    }
}
'@
[CompanyRules]::Swap($Target,$Staged,$Old)
