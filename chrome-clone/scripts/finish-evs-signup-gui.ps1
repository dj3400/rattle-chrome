Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$root = Split-Path $PSScriptRoot -Parent
$profileDir = Join-Path $env:APPDATA 'Rattle Chrome'
if (-not (Test-Path -LiteralPath $profileDir)) { New-Item -ItemType Directory -Path $profileDir -Force | Out-Null }
$outLog = Join-Path $profileDir 'evs-signing.log'
$errLog = Join-Path $profileDir 'evs-signing.err.log'

$form = New-Object System.Windows.Forms.Form
$form.Text = 'Rattle Chrome - Castlabs EVS confirmation'
$form.ClientSize = New-Object System.Drawing.Size(520, 170)
$form.StartPosition = 'CenterScreen'
$form.TopMost = $true
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.MinimizeBox = $false

$label = New-Object System.Windows.Forms.Label
$label.Location = New-Object System.Drawing.Point(16, 16)
$label.Size = New-Object System.Drawing.Size(488, 44)
$label.Text = "Paste the confirmation code from the Castlabs email sent to divon.archibeque1@gmail.com, then press Enter or click Confirm & Sign."

$textBox = New-Object System.Windows.Forms.TextBox
$textBox.Location = New-Object System.Drawing.Point(16, 68)
$textBox.Size = New-Object System.Drawing.Size(488, 28)
$textBox.Font = New-Object System.Drawing.Font('Segoe UI', 12)
$textBox.UseSystemPasswordChar = $true

$okButton = New-Object System.Windows.Forms.Button
$okButton.Text = 'Confirm & Sign'
$okButton.Location = New-Object System.Drawing.Point(392, 116)
$okButton.Size = New-Object System.Drawing.Size(112, 34)
$okButton.DialogResult = [System.Windows.Forms.DialogResult]::OK

$cancelButton = New-Object System.Windows.Forms.Button
$cancelButton.Text = 'Cancel'
$cancelButton.Location = New-Object System.Drawing.Point(292, 116)
$cancelButton.Size = New-Object System.Drawing.Size(90, 34)
$cancelButton.DialogResult = [System.Windows.Forms.DialogResult]::Cancel

$form.Controls.AddRange(@($label, $textBox, $okButton, $cancelButton))
$form.AcceptButton = $okButton
$form.CancelButton = $cancelButton
$form.Add_Shown({ $form.Activate(); $textBox.Focus() })

$result = $form.ShowDialog()
if ($result -ne [System.Windows.Forms.DialogResult]::OK) {
  $form.Dispose()
  exit 0
}
$code = $textBox.Text.Trim()
$form.Dispose()
if (-not $code) {
  [System.Windows.Forms.MessageBox]::Show('No confirmation code was entered.', 'Rattle Chrome', 'OK', 'Warning') | Out-Null
  exit 1
}

$status = New-Object System.Windows.Forms.Form
$status.Text = 'Rattle Chrome - Castlabs EVS signing'
$status.ClientSize = New-Object System.Drawing.Size(500, 145)
$status.StartPosition = 'CenterScreen'
$status.TopMost = $true
$status.FormBorderStyle = 'FixedDialog'
$status.MaximizeBox = $false
$status.MinimizeBox = $false
$status.ControlBox = $false

$statusLabel = New-Object System.Windows.Forms.Label
$statusLabel.Location = New-Object System.Drawing.Point(16, 16)
$statusLabel.Size = New-Object System.Drawing.Size(468, 62)
$statusLabel.Text = "Confirming the Castlabs EVS account and requesting the production VMP signature.`n`nUploading and signing can take a few minutes. Please do not close this window."
$bar = New-Object System.Windows.Forms.ProgressBar
$bar.Location = New-Object System.Drawing.Point(16, 92)
$bar.Size = New-Object System.Drawing.Size(468, 24)
$bar.Style = 'Marquee'
$bar.MarqueeAnimationSpeed = 30
$status.Controls.AddRange(@($statusLabel, $bar))
$status.Add_Shown({ $status.Activate() })
$status.Show()
[System.Windows.Forms.Application]::DoEvents()

$env:EVS_CONFIRM_CODE = $code
$code = $null
if (Test-Path -LiteralPath $outLog) { Remove-Item -LiteralPath $outLog -Force }
if (Test-Path -LiteralPath $errLog) { Remove-Item -LiteralPath $errLog -Force }

$python = (Get-Command python -ErrorAction SilentlyContinue).Source
if (-not $python) { $python = 'python' }
$proc = Start-Process -FilePath $python -ArgumentList @('-u', (Join-Path $PSScriptRoot 'finish-evs-signup.py')) -WorkingDirectory $root -WindowStyle Hidden -PassThru -RedirectStandardOutput $outLog -RedirectStandardError $errLog
while (-not $proc.HasExited) {
  [System.Windows.Forms.Application]::DoEvents()
  Start-Sleep -Milliseconds 150
}
Remove-Item Env:EVS_CONFIRM_CODE -ErrorAction SilentlyContinue
$status.Close()
$status.Dispose()
[System.Windows.Forms.Application]::DoEvents()

$proc.WaitForExit()
$proc.Refresh()
$exitCode = $proc.ExitCode
if ($null -eq $exitCode) { $exitCode = 1 }
$output = ''
if (Test-Path -LiteralPath $outLog) { $output = Get-Content -LiteralPath $outLog -Raw -ErrorAction SilentlyContinue }
$errOutput = ''
if (Test-Path -LiteralPath $errLog) { $errOutput = Get-Content -LiteralPath $errLog -Raw -ErrorAction SilentlyContinue }

if ($exitCode -eq 0) {
  [System.Windows.Forms.MessageBox]::Show("Castlabs EVS production signing succeeded and was verified.`n`nRattle Chrome has been reopened. Sign in to Netflix and try playing a movie.`n`nLog: $outLog", 'Rattle Chrome - Signing complete', 'OK', 'Information') | Out-Null
  exit 0
} else {
  $detail = (($output + "`n" + $errOutput).Trim())
  if ($detail.Length -gt 700) { $detail = $detail.Substring($detail.Length - 700) }
  [System.Windows.Forms.MessageBox]::Show("Signing did not complete (exit $exitCode).`n`n$detail`n`nLog: $outLog", 'Rattle Chrome - Signing failed', 'OK', 'Error') | Out-Null
  exit 1
}
