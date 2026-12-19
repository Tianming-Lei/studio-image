Set sh = CreateObject("WScript.Shell")
sh.Run "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File ""D:\whalelife\gpu-idle-watch.ps1"" -KillAfterSeconds 3600", 0, False
