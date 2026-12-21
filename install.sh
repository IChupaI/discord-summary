#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
[[ $EUID == 0 ]] || { echo 'Запустите sudo bash install.sh'; exit 1; }
apt-get update
apt-get install -y --no-install-recommends nodejs npm ca-certificates
/usr/bin/node -e 'if(parseInt(process.versions.node)<18) process.exit(1)'
app=/opt/discord-summary
cfg=/etc/discord-summary.env
if [[ ! -f $cfg ]]; then
  read -rsp 'Discord Bot Token: ' token
  echo
  read -rsp 'Groq API Key: ' key
  echo
  [[ $token =~ ^[a-zA-Z0-9._-]+$ && $key =~ ^[a-zA-Z0-9._-]+$ ]] || { echo 'Проверьте ключи'; exit 1; }
  ( umask 077
    printf 'DISCORD_TOKEN=%s\nGROQ_API_KEY=%s\nGROQ_MODEL=openai/gpt-oss-120b\nTIME_ZONE=Europe/Moscow\n' "$token" "$key" > "$cfg"
  )
  unset token key
fi
install -d -m 755 "$app"
install -m 644 bot.js state.js core.js core.test.js features.test.js package.json package-lock.json "$app/"
install -m 644 discord-summary.service /etc/systemd/system/
cd "$app"
npm ci --ignore-scripts --no-audit --no-fund
node --test
systemctl daemon-reload
systemctl enable discord-summary
systemctl restart discord-summary
systemctl is-active discord-summary
echo 'Проверьте подключение командой sudo journalctl -u discord-summary -n 20'
