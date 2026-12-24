param(
  [Parameter(Mandatory = $true)]
  [string]$RequestPath
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

function Emit-Result {
  param(
    [string]$Decision,
    [string]$Reason,
    [string]$RequestNonce = "",
    [string]$PlanSha256 = "",
    [int]$ExitCode = 1
  )
  $obj = [ordered]@{
    decision     = $Decision
    reason       = $Reason
    requestNonce = $RequestNonce
    planSha256   = $PlanSha256
  }
  [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress))
  exit $ExitCode
}

if (-not (Test-Path -LiteralPath $RequestPath -PathType Leaf)) {
  Emit-Result -Decision "error" -Reason "REQUEST_FILE_MISSING" -ExitCode 2
}

try {
  $reqRaw = Get-Content -LiteralPath $RequestPath -Raw -Encoding UTF8
  $req = $reqRaw | ConvertFrom-Json
} catch {
  Emit-Result -Decision "error" -Reason "REQUEST_JSON_INVALID" -ExitCode 2
}

$nonce = [string]$req.requestNonce
$expectedSha = [string]$req.planSha256
$snapshotPath = [string]$req.snapshotAbsPath
$repoDisplay = [string]$req.repoDisplay
$slug = [string]$req.slug
$taskId = [string]$req.taskId
$revisionId = [string]$req.revisionId
$stepBanner = [string]$req.stepBanner

if ([string]::IsNullOrWhiteSpace($nonce) -or [string]::IsNullOrWhiteSpace($expectedSha) -or [string]::IsNullOrWhiteSpace($snapshotPath)) {
  Emit-Result -Decision "error" -Reason "REQUEST_FIELDS_MISSING" -ExitCode 2
}

if (-not [Environment]::UserInteractive) {
  Emit-Result -Decision "non_interactive" -Reason "ENV_NOT_USER_INTERACTIVE" -RequestNonce $nonce -PlanSha256 $expectedSha -ExitCode 2
}

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class TlxWinStationProbe {
    [StructLayout(LayoutKind.Sequential)]
    private struct USEROBJECTFLAGS {
        public bool fInherit;
        public bool fReserved;
        public uint dwFlags;
    }

    [DllImport("user32.dll")]
    private static extern IntPtr GetProcessWindowStation();

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool GetUserObjectInformation(
        IntPtr hObj,
        int nIndex,
        ref USEROBJECTFLAGS pvInfo,
        int nLength,
        out int lpnLengthNeeded
    );

    public static bool HasVisibleWindowStation() {
        IntPtr h = GetProcessWindowStation();
        if (h == IntPtr.Zero) return false;
        USEROBJECTFLAGS flags = new USEROBJECTFLAGS();
        int needed = 0;
        if (!GetUserObjectInformation(h, 1, ref flags, Marshal.SizeOf(flags), out needed)) {
            return false;
        }
        return (flags.dwFlags & 0x0001u) != 0u;
    }
}
"@

if (-not [TlxWinStationProbe]::HasVisibleWindowStation()) {
  Emit-Result -Decision "non_interactive" -Reason "NO_VISIBLE_WINDOW_STATION" -RequestNonce $nonce -PlanSha256 $expectedSha -ExitCode 2
}

if (-not (Test-Path -LiteralPath $snapshotPath -PathType Leaf)) {
  Emit-Result -Decision "error" -Reason "SNAPSHOT_MISSING" -RequestNonce $nonce -PlanSha256 $expectedSha -ExitCode 2
}

$rawPlan = [System.IO.File]::ReadAllText($snapshotPath, [System.Text.UTF8Encoding]::new($false))
$normalizedPlan = $rawPlan.Replace("`r`n", "`n").Replace("`r", "`n")
$shaObj = [System.Security.Cryptography.SHA256]::Create()
try {
  $bytes = [System.Text.UTF8Encoding]::new($false).GetBytes($normalizedPlan)
  $hashBytes = $shaObj.ComputeHash($bytes)
  $actualSha = ([System.BitConverter]::ToString($hashBytes)).Replace("-", "").ToLowerInvariant()
} finally {
  $shaObj.Dispose()
}

if ($actualSha -ne $expectedSha.ToLowerInvariant()) {
  Emit-Result -Decision "error" -Reason "SNAPSHOT_DIGEST_MISMATCH" -RequestNonce $nonce -PlanSha256 $actualSha -ExitCode 2
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$script:userDecision = "closed"
$script:explicitApproveClicked = $false

$form = New-Object System.Windows.Forms.Form
$form.Text = "TrellisX Manual 开工确认（独立窗口实验）"
$form.Size = New-Object System.Drawing.Size(780, 620)
$form.MinimumSize = New-Object System.Drawing.Size(640, 480)
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
$form.TopMost = $true
$form.Font = New-Object System.Drawing.Font("Microsoft YaHei UI", 9.5)

$layout = New-Object System.Windows.Forms.TableLayoutPanel
$layout.Dock = [System.Windows.Forms.DockStyle]::Fill
$layout.Padding = New-Object System.Windows.Forms.Padding(14)
$layout.ColumnCount = 1
$layout.RowCount = 5
$layout.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::AutoSize))) | Out-Null
$layout.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::AutoSize))) | Out-Null
$layout.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::Percent, 100))) | Out-Null
$layout.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::AutoSize))) | Out-Null
$layout.RowStyles.Add((New-Object System.Windows.Forms.RowStyle([System.Windows.Forms.SizeType]::AutoSize))) | Out-Null

$bannerLabel = New-Object System.Windows.Forms.Label
$bannerLabel.AutoSize = $true
$bannerLabel.MaximumSize = New-Object System.Drawing.Size(730, 0)
$bannerLabel.ForeColor = [System.Drawing.Color]::FromArgb(140, 45, 25)
$bannerLabel.Font = New-Object System.Drawing.Font("Microsoft YaHei UI", 10, [System.Drawing.FontStyle]::Bold)
if (-not [string]::IsNullOrWhiteSpace($stepBanner)) {
  $bannerLabel.Text = $stepBanner
} else {
  $bannerLabel.Text = "请核对以下隔离实验任务的冻结方案。关闭窗口、按 Esc 或点击「拒绝」均保持待审。"
}
$bannerLabel.Margin = New-Object System.Windows.Forms.Padding(0, 0, 0, 8)
$layout.Controls.Add($bannerLabel, 0, 0)

$metaBox = New-Object System.Windows.Forms.TextBox
$metaBox.Multiline = $true
$metaBox.ReadOnly = $true
$metaBox.BorderStyle = [System.Windows.Forms.BorderStyle]::FixedSingle
$metaBox.BackColor = [System.Drawing.Color]::FromArgb(245, 247, 250)
$metaBox.Dock = [System.Windows.Forms.DockStyle]::Fill
$metaBox.Height = 96
$metaBox.Font = New-Object System.Drawing.Font("Consolas", 9.5)
$metaBox.Text = @(
  "Repo     : $repoDisplay"
  "Task     : $slug  ($taskId)"
  "Revision : $revisionId"
  "SHA-256  : $actualSha"
) -join "`r`n"
$metaBox.Margin = New-Object System.Windows.Forms.Padding(0, 0, 0, 8)
$layout.Controls.Add($metaBox, 0, 1)

$planBox = New-Object System.Windows.Forms.TextBox
$planBox.Multiline = $true
$planBox.ReadOnly = $true
$planBox.ScrollBars = [System.Windows.Forms.ScrollBars]::Both
$planBox.WordWrap = $true
$planBox.Dock = [System.Windows.Forms.DockStyle]::Fill
$planBox.Font = New-Object System.Drawing.Font("Consolas", 9.5)
$planBox.Text = $normalizedPlan.Replace("`n", "`r`n")
$planBox.SelectionStart = 0
$planBox.SelectionLength = 0
$planBox.Margin = New-Object System.Windows.Forms.Padding(0, 0, 0, 10)
$layout.Controls.Add($planBox, 0, 2)

$confirmCheck = New-Object System.Windows.Forms.CheckBox
$confirmCheck.AutoSize = $true
$confirmCheck.Text = "我已核对仓库、任务与上述冻结方案正文，仅允许此版本开工一次"
$confirmCheck.Checked = $false
$confirmCheck.Margin = New-Object System.Windows.Forms.Padding(0, 0, 0, 10)
$layout.Controls.Add($confirmCheck, 0, 3)

$btnPanel = New-Object System.Windows.Forms.FlowLayoutPanel
$btnPanel.Dock = [System.Windows.Forms.DockStyle]::Fill
$btnPanel.FlowDirection = [System.Windows.Forms.FlowDirection]::RightToLeft
$btnPanel.AutoSize = $true

$rejectBtn = New-Object System.Windows.Forms.Button
$rejectBtn.Text = "拒绝（保持待审）"
$rejectBtn.Width = 160
$rejectBtn.Height = 34
$rejectBtn.Margin = New-Object System.Windows.Forms.Padding(8, 0, 0, 0)

$approveBtn = New-Object System.Windows.Forms.Button
$approveBtn.Text = "允许此版本开工一次"
$approveBtn.Width = 180
$approveBtn.Height = 34
$approveBtn.Enabled = $false

$confirmCheck.Add_CheckedChanged({
  $approveBtn.Enabled = $confirmCheck.Checked
})

$rejectBtn.Add_Click({
  $script:userDecision = "rejected"
  $script:explicitApproveClicked = $false
  $form.Close()
})

$approveBtn.Add_Click({
  if ($confirmCheck.Checked) {
    $script:userDecision = "approved"
    $script:explicitApproveClicked = $true
    $form.Close()
  }
})

$btnPanel.Controls.Add($rejectBtn)
$btnPanel.Controls.Add($approveBtn)
$layout.Controls.Add($btnPanel, 0, 4)

$form.Controls.Add($layout)
$form.KeyPreview = $true
$form.Add_KeyDown({
  param($s, $e)
  if ($e.KeyCode -eq [System.Windows.Forms.Keys]::Escape) {
    $script:userDecision = "closed"
    $script:explicitApproveClicked = $false
    $form.Close()
  }
})
# Never set AcceptButton so stray Enter cannot approve
$form.Add_Shown({
  $form.Activate()
  $rejectBtn.Focus()
})

[void]$form.ShowDialog()

if ($script:explicitApproveClicked -and $script:userDecision -eq "approved") {
  Emit-Result -Decision "approved" -Reason "USER_CONFIRMED" -RequestNonce $nonce -PlanSha256 $actualSha -ExitCode 0
} elseif ($script:userDecision -eq "rejected") {
  Emit-Result -Decision "rejected" -Reason "USER_REJECTED" -RequestNonce $nonce -PlanSha256 $actualSha -ExitCode 4
} else {
  Emit-Result -Decision "closed" -Reason "WINDOW_CLOSED" -RequestNonce $nonce -PlanSha256 $actualSha -ExitCode 3
}
