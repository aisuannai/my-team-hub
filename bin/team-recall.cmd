@echo off
rem Windows wrapper: lets agents call bin\team-recall.cmd (or bin\team-recall on PATH).
rem Node.js >= 20 is required.
node "%~dp0team-recall.mjs" %*
