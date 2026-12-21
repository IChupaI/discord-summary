#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
[[ $EUID == 0 ]] || { echo 'Запустите sudo bash install.sh'; exit 1; }
limits_user=''
if (( $# )); then
  if [[ $# != 2 || $1 != --limits-user || ! ${2-} =~ ^[a-z0-9._]{2,32}$ ]]; then
    echo 'Укажите имя аккаунта Discord без @ после --limits-user'
    exit 1
  fi
  limits_user=$2
fi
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
if [[ -n $limits_user ]]; then
  if grep -q '^LIMITS_USERNAME=' "$cfg"; then
    sed -i "s/^LIMITS_USERNAME=.*/LIMITS_USERNAME=$limits_user/" "$cfg"
  else
    printf '\nLIMITS_USERNAME=%s\n' "$limits_user" >> "$cfg"
  fi
fi
systemctl daemon-reload
systemctl enable discord-summary
systemctl restart discord-summary
systemctl is-active discord-summary
echo 'Проверьте подключение командой sudo journalctl -u discord-summary -n 20'
