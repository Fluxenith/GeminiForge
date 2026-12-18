# Sets GF_LANG and the MSG_* texts used by the .sh scripts (macOS, Linux).
# Language: the one picked in the extension panel, else the system language.
# The other scripts source this file.

GF_LANG=""
gf_pref="${XDG_CONFIG_HOME:-$HOME/.config}/GeminiForge/language.txt"
if [ -f "$gf_pref" ]; then
  GF_LANG=$(head -n 1 "$gf_pref" | tr -d '\r\n ')
fi
if [ -z "$GF_LANG" ] && [ "$(uname)" = Darwin ]; then
  # first of the preferred languages, e.g. zh-Hant-TW
  GF_LANG=$(defaults read -g AppleLanguages 2>/dev/null | sed -n '2p' | tr -d ' ",')
fi
if [ -z "$GF_LANG" ]; then
  GF_LANG="${LC_ALL:-${LC_MESSAGES:-$LANG}}"
fi
case "$GF_LANG" in
  ja*) GF_LANG=ja ;;
  ko*) GF_LANG=ko ;;
  zh*[Tt][Ww]* | zh*[Hh][Kk]* | zh*[Mm][Oo]* | zh*[Hh]ant*) GF_LANG=zh-TW ;;
  zh*) GF_LANG=zh-CN ;;
  *) GF_LANG=en ;;
esac

# end of the release zip name for this computer, used in MSG_GET_ZIP
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) gf_zip="-macos-arm64.zip" ;;
  Darwin-*) gf_zip="-macos-x64.zip" ;;
  *-aarch64 | *-arm64) gf_zip="-linux-arm64.zip" ;;
  *) gf_zip="-linux-x64.zip" ;;
esac

case "$GF_LANG" in
zh-TW)
  MSG_SERVER_TITLE="GeminiForge 本機伺服器"
  MSG_MCP_TITLE="GeminiForge MCP 伺服器"
  MSG_FIRST_RUN="第一次執行：正在建置伺服器，大約需要一分鐘..."
  MSG_NO_EXE="找不到 server/geminiforge-server：這份 GeminiForge 裡沒有伺服器程式。"
  MSG_GET_ZIP="請到 https://github.com/Fluxenith/GeminiForge/releases/latest 下載檔名結尾是 $gf_zip 的檔案（不是「Source code」），解壓縮後從新的資料夾啟動。"
  MSG_OR_RUST="或是先到 https://rustup.rs 安裝 Rust，再執行一次就會自動建置。"
  MSG_BUILD_FAILED="建置失敗，請查看上面的錯誤訊息。"
  MSG_AUTO_ON="已設定：之後登入時會自動在背景啟動 GeminiForge 伺服器。"
  MSG_AUTO_ON_HINT="要取消請執行 autostart_off.sh。"
  MSG_AUTO_FAIL="設定失敗。"
  MSG_AUTO_OFF="已取消開機自動啟動。"
  MSG_RESTORE_TITLE="GeminiForge 檔案備份：Gemini 用 write_file / edit_file 改過的檔案"
  MSG_RESTORE_ASK="輸入要復原的備份編號，直接按 Enter 取消："
  ;;
zh-CN)
  MSG_SERVER_TITLE="GeminiForge 本地服务器"
  MSG_MCP_TITLE="GeminiForge MCP 服务器"
  MSG_FIRST_RUN="首次运行：正在构建服务器，大约需要一分钟..."
  MSG_NO_EXE="找不到 server/geminiforge-server：这份 GeminiForge 里没有服务器程序。"
  MSG_GET_ZIP="请到 https://github.com/Fluxenith/GeminiForge/releases/latest 下载文件名以 $gf_zip 结尾的文件（不是「Source code」），解压后从新的文件夹启动。"
  MSG_OR_RUST="或者先到 https://rustup.rs 安装 Rust，再运行一次就会自动构建。"
  MSG_BUILD_FAILED="构建失败，请查看上面的错误信息。"
  MSG_AUTO_ON="已设置：以后登录时会自动在后台启动 GeminiForge 服务器。"
  MSG_AUTO_ON_HINT="要取消请运行 autostart_off.sh。"
  MSG_AUTO_FAIL="设置失败。"
  MSG_AUTO_OFF="已取消开机自动启动。"
  MSG_RESTORE_TITLE="GeminiForge 文件备份：Gemini 用 write_file / edit_file 改过的文件"
  MSG_RESTORE_ASK="输入要恢复的备份编号，直接按 Enter 取消："
  ;;
ja)
  MSG_SERVER_TITLE="GeminiForge ローカルサーバー"
  MSG_MCP_TITLE="GeminiForge MCP サーバー"
  MSG_FIRST_RUN="初回実行：サーバーをビルドしています。1 分ほどかかります..."
  MSG_NO_EXE="server/geminiforge-server が見つかりません：この GeminiForge にはサーバープログラムが入っていません。"
  MSG_GET_ZIP="https://github.com/Fluxenith/GeminiForge/releases/latest から、ファイル名が $gf_zip で終わるもの（「Source code」ではありません）をダウンロードし、展開した新しいフォルダーから起動してください。"
  MSG_OR_RUST="または https://rustup.rs から Rust をインストールしてもう一度実行すると、自動でビルドされます。"
  MSG_BUILD_FAILED="ビルドに失敗しました。上のエラーを確認してください。"
  MSG_AUTO_ON="設定しました：次回からログイン時に GeminiForge サーバーがバックグラウンドで起動します。"
  MSG_AUTO_ON_HINT="取り消すには autostart_off.sh を実行してください。"
  MSG_AUTO_FAIL="設定に失敗しました。"
  MSG_AUTO_OFF="自動起動を解除しました。"
  MSG_RESTORE_TITLE="GeminiForge ファイルのバックアップ：Gemini が write_file / edit_file で変更したファイル"
  MSG_RESTORE_ASK="復元するバックアップ ID を入力、Enter でキャンセル："
  ;;
ko)
  MSG_SERVER_TITLE="GeminiForge 로컬 서버"
  MSG_MCP_TITLE="GeminiForge MCP 서버"
  MSG_FIRST_RUN="처음 실행: 서버를 빌드하는 중입니다. 1분 정도 걸립니다..."
  MSG_NO_EXE="server/geminiforge-server를 찾을 수 없습니다: 이 GeminiForge에는 서버 프로그램이 없습니다."
  MSG_GET_ZIP="'Source code'가 아니라 파일 이름이 ${gf_zip}으로 끝나는 파일을 https://github.com/Fluxenith/GeminiForge/releases/latest 에서 내려받아 압축을 풀고, 새 폴더에서 시작하세요."
  MSG_OR_RUST="또는 https://rustup.rs 에서 Rust를 설치한 뒤 다시 실행하면 자동으로 빌드됩니다."
  MSG_BUILD_FAILED="빌드에 실패했습니다. 위의 오류 메시지를 확인하세요."
  MSG_AUTO_ON="설정 완료: 이제 로그인할 때 GeminiForge 서버가 백그라운드에서 시작됩니다."
  MSG_AUTO_ON_HINT="취소하려면 autostart_off.sh를 실행하세요."
  MSG_AUTO_FAIL="설정에 실패했습니다."
  MSG_AUTO_OFF="자동 시작을 해제했습니다."
  MSG_RESTORE_TITLE="GeminiForge 파일 백업: Gemini가 write_file / edit_file로 바꾼 파일"
  MSG_RESTORE_ASK="복원할 백업 ID 입력, Enter를 누르면 취소: "
  ;;
*)
  MSG_SERVER_TITLE="GeminiForge local server"
  MSG_MCP_TITLE="GeminiForge MCP server"
  MSG_FIRST_RUN="First run: building the server, this takes about a minute..."
  MSG_NO_EXE="server/geminiforge-server not found: this copy of GeminiForge has no server program."
  MSG_GET_ZIP="Download the file whose name ends in $gf_zip, not 'Source code', from https://github.com/Fluxenith/GeminiForge/releases/latest, unzip it and start GeminiForge from the new folder."
  MSG_OR_RUST="Or install Rust from https://rustup.rs and run this again to build the program."
  MSG_BUILD_FAILED="Build failed. See the errors above."
  MSG_AUTO_ON="Done: the GeminiForge server will now start in the background when you log in."
  MSG_AUTO_ON_HINT="To turn this off, run autostart_off.sh."
  MSG_AUTO_FAIL="Setup failed."
  MSG_AUTO_OFF="Autostart turned off."
  MSG_RESTORE_TITLE="GeminiForge file backups: files Gemini changed with write_file / edit_file"
  MSG_RESTORE_ASK="Backup id to restore, or press Enter to cancel: "
  ;;
esac
