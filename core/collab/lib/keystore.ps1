param([string]$Action, [string]$Slot)
$ErrorActionPreference = 'Stop'
# Probe and storage use the same user-scoped TPM key policy and RSA padding.
function Invoke-PlatformKey([string]$Operation, [string]$Name, [byte[]]$Data) {
    $provider = [Security.Cryptography.CngProvider]::new('Microsoft Platform Crypto Provider')
    $probe = $Operation -eq 'detect'
    $key = $null
    $rsa = $null
    try {
        if ($probe -or ($Operation -eq 'save' -and ![Security.Cryptography.CngKey]::Exists($Name,$provider))) {
            $options = [Security.Cryptography.CngKeyCreationParameters]::new()
            $options.Provider = $provider
            $options.ExportPolicy = [Security.Cryptography.CngExportPolicies]::None
            $options.Parameters.Add([Security.Cryptography.CngProperty]::new('Length',[BitConverter]::GetBytes(2048),0))
            $key = [Security.Cryptography.CngKey]::Create([Security.Cryptography.CngAlgorithm]::Rsa,$Name,$options)
        } else {
            $key = [Security.Cryptography.CngKey]::Open($Name,$provider)
        }
        if ($key.ExportPolicy -ne [Security.Cryptography.CngExportPolicies]::None) { throw 'Exportable key' }
        $rsa = [Security.Cryptography.RSACng]::new($key)
        $padding = [Security.Cryptography.RSAEncryptionPadding]::OaepSHA256
        if ($Operation -eq 'load') { return ,($rsa.Decrypt($Data,$padding)) }
        $cipher = $rsa.Encrypt($Data,$padding)
        if (!$probe) { return ,$cipher }
        $plain = $rsa.Decrypt($cipher,$padding)
        return ([Convert]::ToBase64String($plain) -ceq [Convert]::ToBase64String($Data))
    } finally {
        try {
            if ($null -ne $rsa) { $rsa.Dispose() }
        } finally {
            if ($null -ne $key) {
                try { if ($probe) { $key.Delete() } }
                finally { $key.Dispose() }
            }
        }
    }
}

if ($Action -eq 'detect') {
    try {
        $name = 'CompanyCollab-probe-' + [Guid]::NewGuid().ToString('N')
        $sample = [byte[]]([Guid]::NewGuid().ToByteArray() + [Guid]::NewGuid().ToByteArray())
        $passed = Invoke-PlatformKey 'detect' $name $sample
        if ($passed -eq $true) { 'ftpm' } else { 'unavailable' }
    } catch { 'unavailable' }
    exit
}
if ($Action -eq 'probe') {
    Add-Type -AssemblyName System.Security
    $scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
    $sample = [Guid]::NewGuid().ToByteArray()
    $blob = [Security.Cryptography.ProtectedData]::Protect($sample,$null,$scope)
    $plain = [Security.Cryptography.ProtectedData]::Unprotect($blob,$null,$scope)
    if ([Convert]::ToBase64String($plain) -eq [Convert]::ToBase64String($sample)) { 'ready' }
    exit
}
if ($Action -eq 'uuid') { (Get-CimInstance Win32_ComputerSystemProduct).UUID; exit }
$dir = Join-Path $env:LOCALAPPDATA 'CompanyCollab'
$file = Join-Path $dir "$Slot.json"
if ($Action -eq 'clear') {
    if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file -Force }
    exit
}
if ($Action -eq 'load') {
    if (!(Test-Path -LiteralPath $file)) { exit }
    $record = Get-Content -LiteralPath $file -Raw | ConvertFrom-Json
} else {
    $record = [Console]::ReadLine() | ConvertFrom-Json
}
Add-Type -AssemblyName System.Security
$save = $Action -eq 'save'
$bytes = [Convert]::FromBase64String($record.data)
if ($record.mode -eq 'ftpm') {
    $result = Invoke-PlatformKey $Action "CompanyCollab-v1-$Slot" $bytes
} elseif ($record.mode -eq 'dpapi_fallback') {
    $scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
    if ($save) { $result = [Security.Cryptography.ProtectedData]::Protect($bytes,$null,$scope) }
    else { $result = [Security.Cryptography.ProtectedData]::Unprotect($bytes,$null,$scope) }
} else { throw 'Invalid mode' }
$record.data = [Convert]::ToBase64String($result)
if (!$save) { $record | ConvertTo-Json -Compress; exit }
[IO.Directory]::CreateDirectory($dir) | Out-Null
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = [IO.Directory]::GetAccessControl($dir,[Security.AccessControl.AccessControlSections]::Access)
$acl.SetAccessRuleProtection($true,$false)
foreach ($rule in @($acl.GetAccessRules($true,$false,[Security.Principal.SecurityIdentifier]))) {
    $null = $acl.RemoveAccessRuleSpecific($rule)
}
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
[IO.Directory]::SetAccessControl($dir,$acl)
$tmp = Join-Path $dir ([IO.Path]::GetRandomFileName())
[IO.File]::WriteAllText($tmp,($record | ConvertTo-Json -Compress))
if ([IO.File]::Exists($file)) { [IO.File]::Replace($tmp,$file,$null) }
else { [IO.File]::Move($tmp,$file) }
