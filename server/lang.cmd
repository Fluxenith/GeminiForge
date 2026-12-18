@echo off
rem Sets GF_LANG and the MSG_* texts used by the .bat scripts.
rem Language: the one picked in the extension panel, else the Windows display language.
rem Callers run "chcp 65001" first so this UTF-8 file is read correctly.
rem Keep ASCII parentheses out of the texts: they would break the callers' if blocks.
set "GF_LANG="
if exist "%LOCALAPPDATA%\GeminiForge\language.txt" set /p GF_LANG=<"%LOCALAPPDATA%\GeminiForge\language.txt"
if not defined GF_LANG for /f "delims=" %%L in ('powershell -NoProfile -Command "(Get-UICulture).Name"') do set "GF_LANG=%%L"
set "GF_CODE=%GF_LANG%"
set "GF_LANG=en"
if /i "%GF_CODE:~0,2%"=="ja" set "GF_LANG=ja"
if /i "%GF_CODE:~0,2%"=="ko" set "GF_LANG=ko"
if /i "%GF_CODE:~0,2%"=="zh" set "GF_LANG=zh-CN"
if /i "%GF_CODE:~0,2%"=="zh" echo "%GF_CODE%"| findstr /i "TW HK MO Hant" >nul && set "GF_LANG=zh-TW"
set "GF_CODE="
goto :%GF_LANG%

:zh-TW
set "MSG_SERVER_TITLE=GeminiForge 本機伺服器"
set "MSG_MCP_TITLE=GeminiForge MCP 伺服器"
set "MSG_FIRST_RUN=第一次執行：正在建置伺服器，大約需要一分鐘..."
set "MSG_NO_EXE=找不到 server\geminiforge-server.exe：這份 GeminiForge 裡沒有伺服器程式。"
set "MSG_GET_ZIP=請到 https://github.com/Fluxenith/GeminiForge/releases/latest 下載檔名結尾是 -windows-x64.zip 的檔案（不是「Source code」），解壓縮後從新的資料夾啟動。"
set "MSG_ZIP_AV=如果用的已經是這個 zip，可能是防毒軟體把程式刪掉了，請到「Windows 安全性 → 保護歷程記錄」查看。"
set "MSG_OR_RUST=或是先到 https://rustup.rs 安裝 Rust，再執行一次就會自動建置。"
set "MSG_BUILD_FAILED=建置失敗，請查看上面的錯誤訊息。"
set "MSG_AUTO_ON=已設定：之後開機會自動在背景（最小化）啟動 GeminiForge 伺服器。"
set "MSG_AUTO_ON_HINT=要取消請執行 autostart_off.bat。"
set "MSG_AUTO_FAIL=設定失敗。"
set "MSG_AUTO_OFF=已取消開機自動啟動。"
set "MSG_RESTORE_TITLE=GeminiForge 檔案備份：Gemini 用 write_file / edit_file 改過的檔案"
set "MSG_RESTORE_ASK=輸入要復原的備份編號，直接按 Enter 取消："
goto :eof

:zh-CN
set "MSG_SERVER_TITLE=GeminiForge 本地服务器"
set "MSG_MCP_TITLE=GeminiForge MCP 服务器"
set "MSG_FIRST_RUN=首次运行：正在构建服务器，大约需要一分钟..."
set "MSG_NO_EXE=找不到 server\geminiforge-server.exe：这份 GeminiForge 里没有服务器程序。"
set "MSG_GET_ZIP=请到 https://github.com/Fluxenith/GeminiForge/releases/latest 下载文件名以 -windows-x64.zip 结尾的文件（不是「Source code」），解压后从新的文件夹启动。"
set "MSG_ZIP_AV=如果用的已经是这个 zip，可能是杀毒软件把程序删掉了，请到「Windows 安全中心 → 保护历史记录」查看。"
set "MSG_OR_RUST=或者先到 https://rustup.rs 安装 Rust，再运行一次就会自动构建。"
set "MSG_BUILD_FAILED=构建失败，请查看上面的错误信息。"
set "MSG_AUTO_ON=已设置：以后开机会自动在后台（最小化）启动 GeminiForge 服务器。"
set "MSG_AUTO_ON_HINT=要取消请运行 autostart_off.bat。"
set "MSG_AUTO_FAIL=设置失败。"
set "MSG_AUTO_OFF=已取消开机自动启动。"
set "MSG_RESTORE_TITLE=GeminiForge 文件备份：Gemini 用 write_file / edit_file 改过的文件"
set "MSG_RESTORE_ASK=输入要恢复的备份编号，直接按 Enter 取消："
goto :eof

:ja
set "MSG_SERVER_TITLE=GeminiForge ローカルサーバー"
set "MSG_MCP_TITLE=GeminiForge MCP サーバー"
set "MSG_FIRST_RUN=初回実行：サーバーをビルドしています。1 分ほどかかります..."
set "MSG_NO_EXE=server\geminiforge-server.exe が見つかりません：この GeminiForge にはサーバープログラムが入っていません。"
set "MSG_GET_ZIP=https://github.com/Fluxenith/GeminiForge/releases/latest から、ファイル名が -windows-x64.zip で終わるもの（「Source code」ではありません）をダウンロードし、展開した新しいフォルダーから起動してください。"
set "MSG_ZIP_AV=すでにその zip を使っている場合は、ウイルス対策ソフトがプログラムを削除した可能性があります。「Windows セキュリティ → 保護の履歴」を確認してください。"
set "MSG_OR_RUST=または https://rustup.rs から Rust をインストールしてもう一度実行すると、自動でビルドされます。"
set "MSG_BUILD_FAILED=ビルドに失敗しました。上のエラーを確認してください。"
set "MSG_AUTO_ON=設定しました：次回から Windows 起動時に GeminiForge サーバーがバックグラウンド（最小化）で起動します。"
set "MSG_AUTO_ON_HINT=取り消すには autostart_off.bat を実行してください。"
set "MSG_AUTO_FAIL=設定に失敗しました。"
set "MSG_AUTO_OFF=自動起動を解除しました。"
set "MSG_RESTORE_TITLE=GeminiForge ファイルのバックアップ：Gemini が write_file / edit_file で変更したファイル"
set "MSG_RESTORE_ASK=復元するバックアップ ID を入力、Enter でキャンセル："
goto :eof

:ko
set "MSG_SERVER_TITLE=GeminiForge 로컬 서버"
set "MSG_MCP_TITLE=GeminiForge MCP 서버"
set "MSG_FIRST_RUN=처음 실행: 서버를 빌드하는 중입니다. 1분 정도 걸립니다..."
set "MSG_NO_EXE=server\geminiforge-server.exe를 찾을 수 없습니다: 이 GeminiForge에는 서버 프로그램이 없습니다."
set "MSG_GET_ZIP='Source code'가 아니라 파일 이름이 -windows-x64.zip으로 끝나는 파일을 https://github.com/Fluxenith/GeminiForge/releases/latest 에서 내려받아 압축을 풀고, 새 폴더에서 시작하세요."
set "MSG_ZIP_AV=이미 그 zip을 사용했다면 백신 프로그램이 서버 프로그램을 지웠을 수 있습니다. 'Windows 보안 → 보호 기록'을 확인하세요."
set "MSG_OR_RUST=또는 https://rustup.rs 에서 Rust를 설치한 뒤 다시 실행하면 자동으로 빌드됩니다."
set "MSG_BUILD_FAILED=빌드에 실패했습니다. 위의 오류 메시지를 확인하세요."
set "MSG_AUTO_ON=설정 완료: 이제 Windows를 켤 때 GeminiForge 서버가 백그라운드에서 최소화된 상태로 시작됩니다."
set "MSG_AUTO_ON_HINT=취소하려면 autostart_off.bat을 실행하세요."
set "MSG_AUTO_FAIL=설정에 실패했습니다."
set "MSG_AUTO_OFF=자동 시작을 해제했습니다."
set "MSG_RESTORE_TITLE=GeminiForge 파일 백업: Gemini가 write_file / edit_file로 바꾼 파일"
set "MSG_RESTORE_ASK=복원할 백업 ID 입력, Enter를 누르면 취소: "
goto :eof

:en
set "MSG_SERVER_TITLE=GeminiForge local server"
set "MSG_MCP_TITLE=GeminiForge MCP server"
set "MSG_FIRST_RUN=First run: building the server, this takes about a minute..."
set "MSG_NO_EXE=server\geminiforge-server.exe not found: this copy of GeminiForge has no server program."
set "MSG_GET_ZIP=Download the file whose name ends in -windows-x64.zip, not 'Source code', from https://github.com/Fluxenith/GeminiForge/releases/latest, unzip it and start GeminiForge from the new folder."
set "MSG_ZIP_AV=If you already used that zip, antivirus software may have removed the program: check Protection history in Windows Security."
set "MSG_OR_RUST=Or install Rust from https://rustup.rs and run this again to build the program."
set "MSG_BUILD_FAILED=Build failed. See the errors above."
set "MSG_AUTO_ON=Done: the GeminiForge server will now start minimized in the background when Windows starts."
set "MSG_AUTO_ON_HINT=To turn this off, run autostart_off.bat."
set "MSG_AUTO_FAIL=Setup failed."
set "MSG_AUTO_OFF=Autostart turned off."
set "MSG_RESTORE_TITLE=GeminiForge file backups: files Gemini changed with write_file / edit_file"
set "MSG_RESTORE_ASK=Backup id to restore, or press Enter to cancel: "
goto :eof
