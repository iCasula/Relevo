#!/bin/sh
# Installs or updates relevo-host on this Mac, as a service of yours (a LaunchAgent): it starts when you sign in, runs
# as you, hidden, and comes back on its own if it stops. Not before anyone signs in: the agents need your session
# (Claude Code keeps its sign-in in your login keychain). No administrator rights needed.
#
#   Host/deploy/install-mac.sh [--projects <folder>] [--base <folder>] [--name <name>] [--port 47820]
#   Host/deploy/install-mac.sh --uninstall
#
# <base>/app          the program (a few files)
# <base>/data         state, transcripts, the agents' config, temp files, caches and logs/host.log
# <base>/host.env     settings (written once; edit it and run this script again)
# <base>/relevo-host  `relevo-host pair | login | status | update | app | logs` (linked from ~/.local/bin)
#
# <base> is ~/.relevo/host: a path with no spaces, which some build tools trip over. Running the script again updates
# the program and takes this terminal's PATH and Node for the service; it restarts it, so not while agents work
# (`relevo-host update` waits for them). --uninstall removes the service and the link; <base> stays.
set -eu
LABEL=app.relevo.host
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LINK="$HOME/.local/bin/relevo-host"
DOMAIN="gui/$(id -u)"
HERE=$(cd "$(dirname "$0")/.." && pwd)

# Messages in Spanish on a Mac in Spanish, in English otherwise.
case "$(defaults read -g AppleLanguages 2>/dev/null | sed -n 2p)" in *'"es'*|*' es'*) SPANISH=1 ;; *) SPANISH= ;; esac
L() { if [ -n "$SPANISH" ]; then printf '%s\n' "$2"; else printf '%s\n' "$1"; fi; }
die() { L "$1" "$2" >&2; exit 1; }
absolute() { case "$1" in /*) printf '%s' "$1" ;; *) printf '%s/%s' "$PWD" "$1" ;; esac; }

PROJECTS="$HOME/Projects" BASE="" NAME="" PORT=47820 UNINSTALL=""
while [ $# -gt 0 ]; do
  case "$1" in
    --uninstall) UNINSTALL=1; shift; continue ;;
    --projects|--base|--name|--port) [ $# -ge 2 ] || die "$1 needs a value" "$1 necesita un valor" ;;
    *) sed -n '6,7s/^# *//p' "$0" >&2; exit 2 ;;
  esac
  case "$1" in
    --projects) PROJECTS=$(absolute "$2") ;;
    --base) BASE=$(absolute "$2") ;;
    --name) NAME=$2 ;;
    --port) PORT=$2 ;;
  esac
  shift 2
done
case "$PORT" in ''|*[!0-9]*) die "The port must be a number." "El puerto debe ser un número." ;; esac
# The folder of the install that's already here, unless another is asked for.
if [ -z "$BASE" ] && [ -f "$PLIST" ]; then BASE=$(sed -n '/<key>WorkingDirectory</{n;s/.*<string>\(.*\)<\/string>.*/\1/p;}' "$PLIST" | sed 's/&lt;/</g;s/&gt;/>/g;s/&amp;/\&/g'); fi
BASE=${BASE:-$HOME/.relevo/host}

# Stops the running service and waits for it to be gone.
stop_service() {
  launchctl bootout "$DOMAIN/$LABEL" >/dev/null 2>&1 || true
  i=0; while launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1 && [ $i -lt 40 ]; do sleep 0.5; i=$((i + 1)); done
}

if [ -n "$UNINSTALL" ]; then
  stop_service
  rm -f "$PLIST"
  if [ "$(readlink "$LINK" 2>/dev/null)" = "$BASE/relevo-host" ]; then rm -f "$LINK"; fi
  L "Removed the service. The program, its settings and the data are still in $BASE." "Quitado el servicio. El programa, sus ajustes y los datos siguen en $BASE."
  exit 0
fi

launchctl print "$DOMAIN" >/dev/null 2>&1 || die "Run this from your own session on the Mac: the service needs it (over ssh, sign in on its screen first)." \
  "Ejecuta esto desde tu sesión en el Mac: el servicio la necesita (por ssh, inicia sesión antes en su pantalla)."
NODE=$(command -v node) || die "Node.js was not found. Install version 22 or later, for example: brew install node" "No encuentro Node.js. Instala la versión 22 o posterior, por ejemplo: brew install node"
MAJOR=$("$NODE" -p 'process.versions.node.split(".")[0]')
[ "$MAJOR" -ge 22 ] || die "Node $MAJOR is too old: version 22 or later is needed." "Node $MAJOR es demasiado antiguo: hace falta la versión 22 o posterior."
# A version manager's shim or a terminal's own link doesn't work from a service: the program behind it.
case "$NODE" in */shims/*|*/.volta/bin/*|*fnm_multishells*) NODE=$("$NODE" -p process.execPath) ;; esac

[ -f "$PLIST" ] && stop_service
ENV_FILE="$BASE/host.env"
setting() { [ -f "$ENV_FILE" ] && sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*//p" "$ENV_FILE" | tail -1; }
listening() { "$NODE" -e 'const s = require("node:net").connect(Number(process.argv[1]), "127.0.0.1"); s.on("connect", () => process.exit(0)); s.on("error", () => process.exit(1)); setTimeout(() => process.exit(1), 2000)' "$1"; }
[ -f "$ENV_FILE" ] && PORT=$(setting RELEVO_PORT) && PORT=${PORT:-47820}
if listening "$PORT"; then
  die "Something else is using port $PORT (the Relevo app for Mac, or another host): close it, or choose another with --port (RELEVO_PORT in $ENV_FILE once installed)." \
    "Otro programa usa el puerto $PORT (la app Relevo para Mac u otro host): ciérralo o elige otro con --port (RELEVO_PORT en $ENV_FILE si ya está instalado)."
fi

mkdir -p "$BASE/app" "$BASE/data/logs" "$PROJECTS" "$(dirname "$PLIST")" "$(dirname "$LINK")"
rm -rf "$BASE/app/lib" "$BASE/app/ui"
cp -R "$HERE/relevo-host.mjs" "$HERE/lib" "$HERE/ui" "$HERE/VERSION" "$BASE/app/"
if [ ! -f "$ENV_FILE" ]; then
  # The desktop app's page, on 127.0.0.1 only.
  UI_PORT=47821; while [ "$UI_PORT" = "$PORT" ] || listening "$UI_PORT"; do UI_PORT=$((UI_PORT + 2)); done
  (umask 077; cat > "$ENV_FILE" <<SETTINGS
RELEVO_HOST_DATA=$BASE/data
RELEVO_PROJECTS=$PROJECTS
RELEVO_HOST_NAME=${NAME:-$(scutil --get ComputerName 2>/dev/null || hostname)}
RELEVO_PORT=$PORT
RELEVO_UI_PORT=$UI_PORT
RELEVO_MAX_AGENTS=2
RELEVO_MIN_FREE_GB_DATA=1
RELEVO_MIN_FREE_GB_PROJECTS=2
SETTINGS
  )
fi
# The program reads host.env itself.
quoted() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }
printf '#!/bin/sh\nexec %s %s "$@"\n' "$(quoted "$NODE")" "$(quoted "$BASE/app/relevo-host.mjs")" > "$BASE/relevo-host"
chmod +x "$BASE/relevo-host"
ln -sf "$BASE/relevo-host" "$LINK"

# A service gets a bare PATH, so the agents and the tools they run wouldn't be found: it takes this terminal's, without
# the folders that only last as long as the terminal.
OWN_PATH=$(printf '%s' "$PATH" | tr ':' '\n' | grep '^/' | grep -v -e fnm_multishells -e '^/var/folders/' -e '^/private/' -e '^/tmp/' -e node_modules | tr '\n' ':')
SERVICE_PATH=$(printf '%s' "$OWN_PATH$(dirname "$NODE"):$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" | tr ':' '\n' \
  | awk 'NF && !seen[$0]++' | paste -sd: -)
xml() { printf '%s' "$1" | sed 's/&/\&amp;/g;s/</\&lt;/g;s/>/\&gt;/g'; }
# `serve` supervises its own worker (restarts it after an update or a crash, and puts the old version back if the new
# one fails) and writes data/logs/host.log; launchd restarts the supervisor. Interactive: macOS slows the rest down.
cat > "$PLIST" <<XML
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array>
    <string>$(xml "$NODE")</string>
    <string>$(xml "$BASE/app/relevo-host.mjs")</string>
    <string>serve</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$(xml "$BASE")</string>
  <key>EnvironmentVariables</key><dict>
    <key>RELEVO_SUPERVISE</key><string>1</string>
    <key>PATH</key><string>$(xml "$SERVICE_PATH")</string>
    <key>LANG</key><string>$(xml "${LANG:-en_US.UTF-8}")</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>/dev/null</string>
  <key>StandardErrorPath</key><string>$(xml "$BASE/data/logs/launchd.log")</string>
</dict></plist>
XML
launchctl enable "$DOMAIN/$LABEL" >/dev/null 2>&1 || true
launchctl bootstrap "$DOMAIN" "$PLIST"

i=0; until listening "$PORT"; do
  i=$((i + 1))
  if [ $i -ge 40 ]; then
    tail -n 15 "$BASE/data/logs/host.log" "$BASE/data/logs/launchd.log" >&2 2>/dev/null || true
    die "The service doesn't answer on port $PORT. Above, the end of its log." "El servicio no responde en el puerto $PORT. Arriba, el final de su registro."
  fi
  sleep 0.5
done

echo
L "Relevo host $(cat "$BASE/app/VERSION") is running on this Mac, on port $PORT. It starts on its own when you sign in." \
  "Relevo host $(cat "$BASE/app/VERSION") está en marcha en este Mac, en el puerto $PORT. Arranca solo al iniciar sesión."
LOGINS=""
for cli in claude codex agy grok; do
  bin=$(PATH="$SERVICE_PATH" command -v "$cli") || { echo "  $cli: $(L "not found" "no encontrado")"; continue; }
  echo "  $cli: $bin"
  [ "$cli" = agy ] && cli=antigravity
  # Grok Build is added in the app first (Settings › Subscriptions).
  [ "$cli" = grok ] || LOGINS="$LOGINS $cli"
done
case "$(setting RELEVO_PROJECTS)/" in "$HOME/Documents/"*|"$HOME/Desktop/"*|"$HOME/Downloads/"*|"$HOME/Library/Mobile Documents/"*|/Volumes/*)
  L "macOS will ask whether «node» may use your projects' folder: say yes, or the agents can't read it." "macOS preguntará si «node» puede usar la carpeta de tus proyectos: di que sí, o los agentes no podrán leerla." ;;
esac
CMD=relevo-host
case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) CMD=$LINK ;; esac
echo
L "Sign in to each agent you use, for this host:" "Inicia sesión en cada agente que uses, para este host:"
for agent in $LOGINS; do echo "  $CMD login $agent"; done
echo
L "The app: «$CMD app», or Relevo Hosts with the link below. The Mac must be awake for the agents to work." "La app: «$CMD app», o Relevo Hosts con el enlace de abajo. El Mac tiene que estar despierto para que los agentes trabajen."
echo
L "Pairing link (open it on the iPhone, or paste it in Relevo Hosts; don't share it):" "Enlace de vinculación (ábrelo en el iPhone o pégalo en Relevo Hosts; no lo compartas):"
"$BASE/relevo-host" pair
