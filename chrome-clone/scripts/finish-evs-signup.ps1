Set-Location (Split-Path $PSScriptRoot -Parent)
python scripts\finish-evs-signup.py
Write-Host ''
Write-Host "Helper exited with code $LASTEXITCODE. You can close this window after noting any message above."
