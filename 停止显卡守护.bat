@echo off
set /p PID=<"D:\whalelife\logs\gpu-watch.pid"
if "%PID%"=="" echo no pid file & exit /b 1
taskkill /PID %PID% /F
