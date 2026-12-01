@echo off
rem Windows wrapper: lets agents call bin\team-dispatch.cmd (or bin\team-dispatch on PATH).
rem Node.js >= 20 is required.
node "%~dp0team-dispatch.mjs" %*
